import { randomBytes } from "node:crypto"
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest"

import {
  readTaskWorldExecutionAttempt,
  readTaskWorldExecutionAttemptWithAcceptance,
} from "../../src/application/task-world/execution-attempt.js"
import { runTaskCli } from "../../src/cli/task.js"
import {
  sealTaskWorldExecutionGrantV2,
  TASK_WORLD_LIVE_MODEL,
  verifyTaskWorldExecutionGrantV2,
} from "../../src/contracts/task-world-execution-v2.js"
import type { VerifiedAcceptanceRead } from "../../src/runtime/task-world-calibration-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import {
  openTaskWorldHostAuthorizationStore,
  resolveTaskWorldHostAuthorizationRoot,
  type TaskWorldHostAuthorizationObservation,
  type TaskWorldHostAuthorizationStore,
} from "../../src/runtime/task-world-host-authorization-store.js"
import type {
  TaskWorldLiveHostProbe,
  TaskWorldLiveHostProbeResult,
} from "../../src/runtime/task-world-live-host-probe.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  GATEWAY_IMAGE,
  PI_IMAGE,
  PI_IMAGE_ID,
  probeCreates,
  registerExecutionRoot,
  snapshotTask,
} from "./execution-run-fixture.js"
import {
  writeHistoricalLiveClaimV2,
  writeHistoricalLivePolicyV2,
} from "./live-policy-history-fixture.js"

// `goppi task run` through the task CLI on a calibrated task with fake Docker: every refusal
// before the claim leaves the grant unconsumed and contacts nothing, and a pod that cannot start
// after the claim reports the grant consumed and never runs twice. No real provider, no real key.

const EUID = process.geteuid?.() ?? 0
/** The fake Docker's own context and engine, so its pinned session matches the sealed binding. */
const DAEMON = { context_name: "default", engine_id: "fake-engine" }
/** A synthetic key that never names an account; it must reach no terminal output. */
const SYNTHETIC_KEY = `SYNTHETIC-NOT-A-KEY-${"x".repeat(24)}`
const describePosix = process.platform === "win32" ? describe.skip : describe

afterEach(cleanupExecutionFixtures)
afterAll(disposeExecutionSnapshot)

async function newDirectory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(HOST_TEMPORARY_ROOT, prefix))
  registerExecutionRoot(path)
  return path
}

function hostStore(
  home: string,
  overrides: Partial<TaskWorldHostAuthorizationObservation> = {},
): TaskWorldHostAuthorizationStore {
  return openTaskWorldHostAuthorizationStore({
    platform: "linux",
    account: () => ({ uid: EUID, homedir: home }),
    hostIdentity: "host-a",
    ...overrides,
  })
}

function fakeProbe(daemon: TaskWorldLiveHostProbeResult | typeof DAEMON = DAEMON) {
  const result: TaskWorldLiveHostProbeResult =
    "kind" in daemon
      ? daemon
      : { kind: "supported", daemon, pi_image_id: PI_IMAGE_ID, duration_ms: 12, cleanup: "removed" }
  return vi.fn<TaskWorldLiveHostProbe>(async () => result)
}

/**
 * A host capability probe that also says when a run has passed it: the run's next step is the Pi
 * version check.
 */
function arrivingProbe() {
  let arrive: () => void = () => undefined
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve
  })
  const inner = fakeProbe()
  const probe = vi.fn<TaskWorldLiveHostProbe>(async (...args) => {
    const result = await inner(...args)
    arrive()
    return result
  })
  return { probe, arrived }
}

/**
 * Starts the first of two runs of one grant with its Pi version probe held open until `gate` exists,
 * and returns once that probe is reserved.
 */
async function runHoldingVersionProbe(
  ready: Awaited<ReturnType<typeof grantedTask>>,
  live: NonNullable<Parameters<typeof runTaskCli>[1]["live"]>,
) {
  const gate = join(ready.inputs, "version-probe-gate")
  // A failure anywhere below still releases the held probe container.
  onTestFinished(() => writeFile(gate, "").catch(() => undefined))
  await ready.task.fake.configure({ piVersionHoldUntil: gate })
  let done = false
  const first = cli(ready.run(), live).finally(() => {
    done = true
  })
  while (probeCreates(await ready.task.fake.calls()) === 0) {
    expect(done).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { first, release: () => writeFile(gate, "") }
}

async function privateJson(directory: string, value: unknown, mode = 0o600): Promise<string> {
  const path = join(directory, `${randomBytes(4).toString("hex")}.json`)
  await writeFile(path, JSON.stringify(value), { mode })
  await chmod(path, mode)
  return path
}

async function cli(argv: readonly string[], live: Parameters<typeof runTaskCli>[1]["live"]) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runTaskCli(argv, {
    cwd: "/",
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    ...(live === undefined ? {} : { live }),
  })
  return { code, stdout: stdout.join(""), stderr: stderr.join("") }
}

/** A calibrated task with a sealed live policy and grant, through the CLI as an operator would. */
async function grantedTask() {
  const task = await snapshotTask()
  const { fixture } = task
  const home = await newDirectory("goppi-live-run-home-")
  const inputs = await newDirectory("goppi-live-run-inputs-")
  const attempts = await newDirectory("goppi-live-run-attempts-")
  const store = hostStore(home)
  const base = ["--project", fixture.projectRoot, "--task", fixture.taskId]
  const policyFile = await privateJson(inputs, {
    schema: "goppi.task_world_execution_policy_input.v2",
    test_id: fixture.testId,
    pi_image_repo_digest: PI_IMAGE,
    gateway_image_repo_digest: GATEWAY_IMAGE,
    model: TASK_WORLD_LIVE_MODEL,
    allowed_new_paths: ["src/new.js"],
    max_gateway_requests: 4,
    max_gateway_request_bytes: 64 * 1024,
    max_output_tokens: 256,
    workload_timeout_ms: 60_000,
    max_reported_cost_usd: 0.25,
  })
  expect(
    (
      await cli(["policy", ...base, "--policy-file", policyFile], {
        hostStore: store,
        probe: fakeProbe(),
      })
    ).code,
  ).toBe(0)
  const authorizationFile = await privateJson(inputs, {
    schema: "goppi.task_world_execution_authorization_input.v1",
    operator_label: "operator-declared",
    expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    max_gateway_requests: 4,
    max_reported_cost_usd: 0.2,
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
  })
  const grantFile = join(inputs, "grant.json")
  expect(
    (
      await cli(
        ["grant", ...base, "--authorization-file", authorizationFile, "--grant-out", grantFile],
        { hostStore: store },
      )
    ).code,
  ).toBe(0)
  const run = (extra: readonly string[] = []) => [
    "run",
    ...base,
    "--workspace-root",
    attempts,
    "--grant-file",
    grantFile,
    "--docker",
    task.fake.executable,
    ...extra,
  ]
  return { task, fixture, home, store, inputs, attempts, policyFile, grantFile, base, run }
}

async function storedLive(projectRoot: string, taskId: string) {
  return (await openTaskWorldExecutionStore(projectRoot, taskId)).inspectV2()
}

/**
 * A calibrated task whose live policy an earlier build sealed for the retired glm-5.3, with a grant
 * sealed for it then: task grant seals none for it any more.
 */
async function retiredPolicyTask() {
  const task = await snapshotTask()
  const { fixture } = task
  const home = await newDirectory("goppi-live-run-home-")
  const inputs = await newDirectory("goppi-live-run-inputs-")
  const attempts = await newDirectory("goppi-live-run-attempts-")
  const store = hostStore(home)
  const policy = await writeHistoricalLivePolicyV2({
    ...fixture,
    piImage: PI_IMAGE,
    gatewayImage: GATEWAY_IMAGE,
    hostStore: store,
    daemon: DAEMON,
  })
  const body = {
    schema: "goppi.task_world_execution_grant.v2",
    task_id: policy.task_id,
    attempt_id: policy.attempt_id,
    policy_digest: policy.content_digest,
    authorization_id: `grant-${randomBytes(16).toString("hex")}`,
    authorized_by: "operator-declared",
    authorized_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    max_gateway_requests: policy.max_gateway_requests,
    max_reported_cost_usd: 0.2,
    provenance: "operator_declared_unverified",
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
    host_binding: policy.host_binding,
  } as const
  const sealed = await store.sealGrantBinding(body)
  if (sealed.state !== "sealed") throw new Error(`grant not sealed: ${sealed.state}`)
  const grant = sealTaskWorldExecutionGrantV2({
    ...body,
    host_binding_mac: sealed.host_binding_mac,
  })
  const grantFile = await privateJson(inputs, grant)
  const probe = fakeProbe()
  const resolveCredential = vi.fn(async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }))
  const run = [
    "run",
    "--project",
    fixture.projectRoot,
    "--task",
    fixture.taskId,
    "--workspace-root",
    attempts,
    "--grant-file",
    grantFile,
    "--docker",
    task.fake.executable,
  ]
  return {
    fixture,
    home,
    store,
    inputs,
    attempts,
    policy,
    grant,
    probe,
    resolveCredential,
    run,
    live: { hostStore: store, probe, resolveCredential },
  }
}

/**
 * Task policy, task grant and task run on a retired policy, with this account's host records as
 * `store` reads them: policy and grant refuse it as retired before any probe, the run claims,
 * probes and reads nothing, none of them writes, and all three name the task view's own next
 * action and its sentence.
 */
async function expectRetiredRefusalsFollowView(
  retired: Awaited<ReturnType<typeof retiredPolicyTask>>,
  store: TaskWorldHostAuthorizationStore,
  expected: Readonly<{ gate: string; next: string; text: string }>,
) {
  const { fixture, inputs, probe, resolveCredential } = retired
  const base = ["--project", fixture.projectRoot, "--task", fixture.taskId]
  const before = await storedLive(fixture.projectRoot, fixture.taskId)
  const shown = await cli(["show", ...base], { hostStore: store })
  expect(JSON.parse(shown.stdout)).toMatchObject({
    execution_gate: expected.gate,
    next_action: expected.next,
  })
  const policyFile = await privateJson(inputs, {
    schema: "goppi.task_world_execution_policy_input.v2",
    test_id: fixture.testId,
    pi_image_repo_digest: PI_IMAGE,
    gateway_image_repo_digest: GATEWAY_IMAGE,
    model: TASK_WORLD_LIVE_MODEL,
    allowed_new_paths: ["src/new.js"],
    max_gateway_requests: 4,
    max_gateway_request_bytes: 64 * 1024,
    max_output_tokens: 256,
    workload_timeout_ms: 60_000,
    max_reported_cost_usd: 0.25,
  })
  const authorizationFile = await privateJson(inputs, {
    schema: "goppi.task_world_execution_authorization_input.v1",
    operator_label: "operator-declared",
    expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    max_gateway_requests: 4,
    max_reported_cost_usd: 0.2,
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
  })
  const grantOut = join(inputs, "new-grant.json")
  for (const argv of [
    ["policy", ...base, "--policy-file", policyFile],
    ["grant", ...base, "--authorization-file", authorizationFile, "--grant-out", grantOut],
  ]) {
    const policyProbe = fakeProbe()
    const refused = await cli(argv, { hostStore: store, probe: policyProbe })
    expect(refused, argv[0]).toMatchObject({ code: 3, stdout: "" })
    const error = JSON.parse(refused.stderr).error
    expect(error, argv[0]).toMatchObject({
      code: "policy_model_retired",
      next_action: expected.next,
    })
    // Only the view's own reading names the attempt; the refusal states nothing more about it.
    expect(Object.keys(error).sort(), argv[0]).toEqual(
      [
        "code",
        "next_action",
        "task_id",
        ...(argv[0] === "policy" ? ["host_capability"] : []),
      ].sort(),
    )
    const human = await cli([...argv, "--human"], { hostStore: store, probe: policyProbe })
    expect(human.stderr).toContain("was sealed for a retired model")
    expect(human.stderr).toContain(`Next: ${expected.next}.`)
    expect(human.stderr).toContain(expected.text)
    expect(policyProbe).not.toHaveBeenCalled()
  }
  const ran = await cli(retired.run, { ...retired.live, hostStore: store })
  expect(ran).toMatchObject({ code: 3, stdout: "" })
  expect(JSON.parse(ran.stderr).error.next_action).toBe(expected.next)
  const ranHuman = await cli([...retired.run, "--human"], { ...retired.live, hostStore: store })
  expect(ranHuman.stderr).toContain(`Next: ${expected.next}.`)
  expect(ranHuman.stderr).toContain(expected.text)
  expect(probe).not.toHaveBeenCalled()
  expect(resolveCredential).not.toHaveBeenCalled()
  expect(await storedLive(fixture.projectRoot, fixture.taskId)).toEqual(before)
  expect(await readdir(inputs)).not.toContain("new-grant.json")
  expect(await readdir(retired.attempts)).toEqual([])
}

describePosix("goppi task run", { timeout: 180_000 }, () => {
  it("refuses before the claim without consuming the grant or contacting anything", async () => {
    const ready = await grantedTask()
    const { fixture } = ready
    const withKey = { resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }) }

    // No key configured: the real resolver finds none, before any host check or claim.
    const probe = fakeProbe()
    const missing = await cli(ready.run(), { hostStore: ready.store, probe })
    expect(missing).toMatchObject({ code: 3, stdout: "" })
    expect(JSON.parse(missing.stderr)).toEqual({
      error: {
        code: "credential_missing",
        task_id: fixture.taskId,
        attempt_id: expect.stringMatching(/^pi-[a-f0-9]{32}$/u),
        grant_consumption: "not_consumed",
        grant_consumed: false,
        provider_contact: { state: "not_contacted" },
        next_action: "configure_credential",
      },
    })
    expect(probe).not.toHaveBeenCalled()
    const missingHuman = await cli(ready.run(["--human"]), { hostStore: ready.store, probe })
    expect(missingHuman.stderr).toContain("GLM_API_KEY")
    expect(missingHuman.stderr).toContain(
      "The grant was not consumed and no provider was contacted",
    )

    // A grant file another user could read is never used.
    await chmod(ready.grantFile, 0o644)
    const readable = await cli(ready.run(), { hostStore: ready.store, probe, ...withKey })
    expect(JSON.parse(readable.stderr).error).toMatchObject({
      code: "grant_file_invalid",
      cause: "mode_not_private",
      grant_consumption: "not_consumed",
      grant_consumed: false,
      next_action: "fix_grant_file",
    })
    // Only the attempt was judged: nothing about a file that could not be read.
    const readableHuman = await cli(ready.run(["--human"]), {
      hostStore: ready.store,
      probe,
      ...withKey,
    })
    expect(readableHuman.stderr).toContain("the grant file was not read")
    expect(readableHuman.stderr).not.toContain("stays usable")
    await chmod(ready.grantFile, 0o600)

    // The capability check observes another daemon, or fails: the host is refused.
    const otherDaemon = await cli(ready.run(), {
      hostStore: ready.store,
      probe: fakeProbe({ context_name: "default", engine_id: "another-engine" }),
      ...withKey,
    })
    expect(JSON.parse(otherDaemon.stderr).error).toMatchObject({
      code: "host_binding_mismatch",
      grant_consumption: "not_consumed",
      grant_consumed: false,
      next_action: "run_on_policy_host",
    })
    // This account's host records on the policy's host decide, so the grant stays usable there.
    const otherDaemonHuman = await cli(ready.run(["--human"]), {
      hostStore: ready.store,
      probe: fakeProbe({ context_name: "default", engine_id: "another-engine" }),
      ...withKey,
    })
    expect(otherDaemonHuman.stderr).toContain("it stays usable until it expires")
    const unsupported = await cli(ready.run(), {
      hostStore: ready.store,
      probe: fakeProbe({
        kind: "unsupported",
        cause: "engine_api_refused",
        code: "ENGINE_SOCKET_UNTRUSTED",
        duration_ms: 3,
        cleanup: "not_needed",
      }),
      ...withKey,
    })
    expect(JSON.parse(unsupported.stderr).error).toMatchObject({
      code: "host_unsupported",
      cause: "engine_api_refused",
      docker_code: "ENGINE_SOCKET_UNTRUSTED",
      grant_consumption: "not_consumed",
      grant_consumed: false,
      next_action: "fix_host_prerequisite",
    })

    // A sealed pin Docker lists only under another spelling needs a new task; another image keeps
    // the host prerequisite. Neither consumes the grant.
    const imageProbe = (reported: readonly string[]) =>
      fakeProbe({
        kind: "image_refused",
        daemon: DAEMON,
        role: "gateway",
        code: "IMAGE_IDENTITY_MISMATCH",
        reported_repo_digests: reported,
        duration_ms: 3,
        cleanup: "not_needed",
      })
    const digest = GATEWAY_IMAGE.slice(GATEWAY_IMAGE.indexOf("@"))
    const respelled = `docker.io/library/node${digest}`
    const spelling = await cli(ready.run(), {
      hostStore: ready.store,
      probe: imageProbe([respelled, `node@sha256:${"9".repeat(64)}`]),
      ...withKey,
    })
    expect(JSON.parse(spelling.stderr).error).toMatchObject({
      code: "gateway_image_mismatch",
      reported_repo_digests: [respelled],
      grant_consumption: "not_consumed",
      next_action: "create_new_task",
    })
    const spellingHuman = await cli([...ready.run(), "--human"], {
      hostStore: ready.store,
      probe: imageProbe([respelled]),
      ...withKey,
    })
    expect(spellingHuman.stderr).toContain(`it lists the same digest as ${respelled}`)
    expect(spellingHuman.stderr).not.toContain("stays usable")
    const otherImage = await cli(ready.run(), {
      hostStore: ready.store,
      probe: imageProbe([`node@sha256:${"9".repeat(64)}`]),
      ...withKey,
    })
    expect(JSON.parse(otherImage.stderr).error).toMatchObject({
      code: "gateway_image_mismatch",
      next_action: "fix_host_prerequisite",
    })
    expect(JSON.parse(otherImage.stderr).error).not.toHaveProperty("reported_repo_digests")

    // An attempt root another user can read is refused before anything is created below it.
    await chmod(ready.attempts, 0o750)
    const root = await cli(ready.run(), { hostStore: ready.store, probe: fakeProbe(), ...withKey })
    expect(JSON.parse(root.stderr).error).toMatchObject({
      code: "attempt_root_invalid",
      next_action: "prepare_attempt_root",
    })
    await chmod(ready.attempts, 0o700)

    // Nothing above recorded a grant or claim, created an attempt copy or printed the key.
    expect(await storedLive(fixture.projectRoot, fixture.taskId)).toMatchObject({
      grant: null,
      claim: null,
    })
    expect(await readdir(ready.attempts)).toEqual([])
    for (const output of [
      missing,
      missingHuman,
      readable,
      readableHuman,
      otherDaemon,
      otherDaemonHuman,
      unsupported,
      spelling,
      spellingHuman,
      otherImage,
      root,
    ])
      expect(`${output.stdout}${output.stderr}`).not.toContain(SYNTHETIC_KEY)
  })

  it("refuses a retired glm-5.3 policy before the claim, any probe or the credential", async () => {
    const retired = await retiredPolicyTask()
    const { fixture, policy, probe, resolveCredential } = retired
    const refused = await cli(retired.run, retired.live)
    expect(refused).toMatchObject({ code: 3, stdout: "" })
    expect(JSON.parse(refused.stderr).error).toMatchObject({
      code: "policy_model_retired",
      attempt_id: policy.attempt_id,
      grant_consumption: "not_consumed",
      grant_consumed: false,
      provider_contact: { state: "not_contacted" },
      next_action: "create_new_task",
    })
    const human = await cli([...retired.run, "--human"], retired.live)
    expect(human.stderr).toContain(`the live model is ${TASK_WORLD_LIVE_MODEL}`)
    expect(human.stderr).toContain("The grant was not consumed and no provider was contacted")
    expect(human.stderr).toContain("Next: create_new_task.")
    expect(probe).not.toHaveBeenCalled()
    expect(resolveCredential).not.toHaveBeenCalled()
    const stored = await storedLive(fixture.projectRoot, fixture.taskId)
    expect(stored).toEqual({ policy, grant: null, claim: null })
    expect(await readdir(retired.attempts)).toEqual([])
  })

  it("answers a retired policy's attempt an earlier build claimed with that claim", async () => {
    const retired = await retiredPolicyTask()
    const { fixture, policy, grant, store, probe, resolveCredential } = retired
    await writeHistoricalLiveClaimV2({
      projectRoot: fixture.projectRoot,
      policy,
      grant,
      hostStore: store,
      daemon: DAEMON,
    })
    const refused = await cli(retired.run, retired.live)
    expect(refused).toMatchObject({ code: 3, stdout: "" })
    const error = JSON.parse(refused.stderr).error
    expect(error).toMatchObject({
      code: "grant_already_claimed",
      grant_consumption: "consumed",
      grant_consumed: true,
      next_action: "resolve_unstarted_claim",
    })
    const shown = await cli(["show", "--project", fixture.projectRoot, "--task", fixture.taskId], {
      hostStore: store,
    })
    expect(JSON.parse(shown.stdout)).toMatchObject({
      execution_gate: "grant_claimed_not_started",
      policy_attempt: "consumed",
      next_action: error.next_action,
    })
    // The result names the reported cost the retired policy declared, never the grant's own.
    const result = await cli(
      ["result", "--project", fixture.projectRoot, "--task", fixture.taskId],
      {
        hostStore: store,
      },
    )
    expect(JSON.parse(result.stdout).attempt.declared_reported_cost).toEqual({
      max_reported_cost_usd: policy.max_reported_cost_usd,
      measurement: "not_measured",
      reported_cost_is_not_provider_billing_cap: true,
    })
    // One next action: the claimed attempt's, never a second one from the refusal.
    const human = await cli([...retired.run, "--human"], retired.live)
    expect(human.stderr).toContain("Next: resolve_unstarted_claim.")
    expect(human.stderr).not.toContain("create_new_task")
    expect(human.stderr).not.toContain("no longer starts")
    expect(probe).not.toHaveBeenCalled()
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("names the view's step for a retired policy's attempt the host records consumed", async () => {
    const retired = await retiredPolicyTask()
    const acquired = await retired.store.acquire({
      daemon: DAEMON,
      authorizationId: retired.grant.authorization_id,
      grantDigest: retired.grant.content_digest,
      policyDigest: retired.policy.content_digest,
      attemptId: retired.policy.attempt_id,
    })
    expect(acquired.state).toBe("acquired")
    await expectRetiredRefusalsFollowView(retired, retired.store, {
      gate: "grant_consumed_claim_unrecorded",
      next: "preserve_evidence",
      text: "preserve the project and the host state",
    })
  })

  it("names the view's step for a retired policy's attempt an earlier build claimed", async () => {
    const retired = await retiredPolicyTask()
    await writeHistoricalLiveClaimV2({
      projectRoot: retired.fixture.projectRoot,
      policy: retired.policy,
      grant: retired.grant,
      hostStore: retired.store,
      daemon: DAEMON,
    })
    await expectRetiredRefusalsFollowView(retired, retired.store, {
      gate: "grant_claimed_not_started",
      next: "resolve_unstarted_claim",
      text: "a person must decide",
    })
  })

  it("claims nothing about a retired policy's attempt on a host that never held it", async () => {
    const retired = await retiredPolicyTask()
    // The policy host consumed the attempt; another host cannot see that, and says no more.
    const acquired = await retired.store.acquire({
      daemon: DAEMON,
      authorizationId: retired.grant.authorization_id,
      grantDigest: retired.grant.content_digest,
      policyDigest: retired.policy.content_digest,
      attemptId: retired.policy.attempt_id,
    })
    expect(acquired.state).toBe("acquired")
    const otherHome = await newDirectory("goppi-live-run-other-home-")
    const other = hostStore(otherHome, { hostIdentity: "host-b" })
    await expectRetiredRefusalsFollowView(retired, other, {
      gate: "policy_prepared",
      next: "create_new_task",
      text: "only a new task, whose policy names the live model, can try again",
    })
    const ran = await cli(retired.run, { ...retired.live, hostStore: other })
    expect(JSON.parse(ran.stderr).error).toMatchObject({
      code: "policy_model_retired",
      grant_consumption: "unknown",
      grant_consumed: null,
    })
    // Reading there minted no host key.
    expect(await readdir(otherHome)).toEqual([])
  })

  it("names the view's step for a retired policy whose host records cannot be verified", async () => {
    const retired = await retiredPolicyTask()
    const root = resolveTaskWorldHostAuthorizationRoot({
      platform: "linux",
      account: () => ({ uid: EUID, homedir: retired.home }),
    })
    if (root.state !== "supported") throw new Error(`host root: ${root.state}`)
    await chmod(root.path, 0o777)
    try {
      await expectRetiredRefusalsFollowView(retired, retired.store, {
        gate: "execution_evidence_invalid",
        next: "preserve_evidence",
        text: "Preserve the project directory for diagnosis",
      })
      // Nothing is known where the records cannot be verified, so no declaration is named either.
      const { fixture } = retired
      const result = await cli(
        ["result", "--project", fixture.projectRoot, "--task", fixture.taskId],
        { hostStore: retired.store },
      )
      expect(JSON.parse(result.stdout).view.execution_gate).toBe("execution_evidence_invalid")
      expect(JSON.parse(result.stdout).attempt).not.toHaveProperty("declared_reported_cost")
    } finally {
      await chmod(root.path, 0o700)
    }
  })

  it("settles a signal before the claim as interrupted, with the grant unconsumed", async () => {
    const ready = await grantedTask()
    const stdout: string[] = []
    const stderr: string[] = []
    // Ctrl-C arrives as soon as the command holds the signals.
    const code = await runTaskCli(ready.run(), {
      cwd: "/",
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      live: {
        hostStore: ready.store,
        probe: fakeProbe(),
        resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
      },
      signalSource: {
        on: (signal, listener) => {
          if (signal === "SIGINT") queueMicrotask(listener)
        },
        off: () => undefined,
      },
    })
    expect(code).toBe(130)
    const output = stderr.join("")
    expect(output).toContain("Stopping the live attempt")
    expect(JSON.parse(output.slice(output.indexOf("{")))).toMatchObject({
      error: { code: "interrupted", grant_consumption: "not_consumed", next_action: "run_again" },
    })
    expect(stdout.join("")).toBe("")
    expect(await storedLive(ready.fixture.projectRoot, ready.fixture.taskId)).toMatchObject({
      grant: null,
      claim: null,
    })
  })

  it("rejects options that would carry a key or grant bytes", async () => {
    const ready = await grantedTask()
    for (const argv of [
      ready.run().filter((_, index) => index < 7),
      [...ready.run(), "--api-key", SYNTHETIC_KEY],
      [...ready.run(), "--grant", "{}"],
      [...ready.run(), "--include", "src/state.js"],
    ])
      expect(await cli(argv, { hostStore: ready.store })).toEqual({
        code: 3,
        stdout: "",
        stderr: `${JSON.stringify({ error: { code: "task_usage_invalid" } })}\n`,
      })
  })

  it("reports the grant consumed after the claim even when the pod cannot start", async () => {
    const ready = await grantedTask()
    const { fixture } = ready
    const live = {
      hostStore: ready.store,
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }
    // The fake daemon cannot serve a live pod, so the owner stops before reserving one.
    const first = await cli(ready.run(), live)
    expect(first).toMatchObject({ code: 3, stderr: "" })
    expect(JSON.parse(first.stdout)).toMatchObject({
      state: "handed_to_owner",
      task_id: fixture.taskId,
      grant_consumption: "consumed",
      grant_consumed: true,
      provider_contact: { state: "not_contacted" },
      model_completion: { state: "not_reached" },
      evidence: "not_started",
      attempt: { gate: "grant_claimed_not_started", outcome: null, cleanup: "not_started" },
      next_action: "resolve_unstarted_claim",
    })
    // The owner's answer keeps its fixed detail code, never message text.
    expect(JSON.parse(first.stdout).attempt).toMatchObject({
      executor_code: expect.any(String),
      executor_detail: expect.stringMatching(/^[A-Z][A-Z_]{0,63}$/u),
    })
    expect((await storedLive(fixture.projectRoot, fixture.taskId)).claim).not.toBeNull()
    const show = await cli(["show", ...ready.base], live)
    expect(JSON.parse(show.stdout)).toMatchObject({
      execution_gate: "grant_claimed_not_started",
      policy_attempt: "consumed",
      next_action: "resolve_unstarted_claim",
    })
    // A claimed attempt that never started still names the policy's declared reported cost.
    const result = JSON.parse((await cli(["result", ...ready.base], live)).stdout)
    expect(result.attempt.declared_reported_cost).toEqual({
      max_reported_cost_usd: 0.25,
      measurement: "not_measured",
      reported_cost_is_not_provider_billing_cap: true,
    })

    // The same grant never dispatches again, here or from any copy of the project.
    const again = await cli(ready.run(), live)
    expect(again.code).toBe(3)
    expect(JSON.parse(again.stderr).error).toMatchObject({
      code: "grant_already_claimed",
      grant_consumption: "consumed",
      grant_consumed: true,
      provider_contact: { state: "not_contacted" },
      next_action: "resolve_unstarted_claim",
    })
    for (const text of [first.stdout, first.stderr, again.stdout, again.stderr])
      expect(text).not.toContain(SYNTHETIC_KEY)
  })

  it("keeps a grant consumed when the host claimed it but the project claim was not written", async () => {
    const ready = await grantedTask()
    const { fixture } = ready
    const taskDir = join(fixture.projectRoot, ".goppi/task-world-tasks", fixture.taskId)
    const real = ready.store
    let sabotage = true
    // The host records are acquired; then the project refuses every write, as on a full disk.
    const sabotaging: typeof real = {
      ...real,
      acquire: async (request) => {
        const result = await real.acquire(request)
        if (sabotage) await chmod(taskDir, 0o500)
        return result
      },
    }
    const withKey = {
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }
    const first = await cli(ready.run(), { ...withKey, hostStore: sabotaging })
    await chmod(taskDir, 0o700)
    sabotage = false
    expect(first).toMatchObject({ code: 3, stdout: "" })
    expect(JSON.parse(first.stderr).error).toMatchObject({
      code: "claim_unrecorded_after_consumption",
      grant_consumption: "consumed",
      grant_consumed: true,
      next_action: "preserve_evidence",
    })
    expect((await storedLive(fixture.projectRoot, fixture.taskId)).claim).toBeNull()

    // Every surface reads the host records: the attempt is spent, never available.
    const show = await cli(["show", ...ready.base], { hostStore: real })
    expect(JSON.parse(show.stdout)).toMatchObject({
      execution_gate: "grant_consumed_claim_unrecorded",
      policy_attempt: "consumed",
      next_action: "preserve_evidence",
    })
    const human = await cli(["show", ...ready.base, "--human"], { hostStore: real })
    expect(human.stdout).toContain("never reuse it")

    // The same grant again, and a new grant for the same policy, never dispatch. Its claim decision
    // admits it (no project claim), so it waits briefly for an attempt that never shows.
    const again = await cli(ready.run(), { ...withKey, hostStore: real, claimSettleMs: 50 })
    expect(JSON.parse(again.stderr).error).toMatchObject({
      code: "grant_already_claimed",
      grant_consumption: "consumed",
      next_action: "preserve_evidence",
    })
    const againHuman = await cli(ready.run(["--human"]), {
      ...withKey,
      hostStore: real,
      claimSettleMs: 50,
    })
    expect(againHuman.stderr).not.toContain("stays usable")
    const authorizationFile = await privateJson(ready.inputs, {
      schema: "goppi.task_world_execution_authorization_input.v1",
      operator_label: "operator-declared-2",
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      max_gateway_requests: 4,
      max_reported_cost_usd: 0.2,
      accepts_unverified_local_review: true,
      reported_cost_is_not_provider_billing_cap: true,
    })
    // No new grant can be sealed for an attempt the host records already consumed.
    const secondGrant = join(ready.inputs, "grant-2.json")
    const grantArgs = [
      "grant",
      ...ready.base,
      "--authorization-file",
      authorizationFile,
      "--grant-out",
      secondGrant,
    ]
    const sealed = await cli(grantArgs, { hostStore: real })
    expect(sealed).toMatchObject({ code: 3, stdout: "" })
    expect(JSON.parse(sealed.stderr).error).toMatchObject({
      code: "policy_attempt_consumed",
      next_action: "preserve_evidence",
    })
    await expect(stat(secondGrant)).rejects.toMatchObject({ code: "ENOENT" })
    // Preparing the same policy again answers the spent attempt, never a grant to seal.
    const policyArgs = ["policy", ...ready.base, "--policy-file", ready.policyFile]
    const prepared = await cli(policyArgs, { hostStore: real, probe: fakeProbe() })
    expect(JSON.parse(prepared.stdout)).toMatchObject({
      publication: "existing",
      attempt: "grant_consumed_claim_unrecorded",
      next_action: "preserve_evidence",
    })
    const preparedHuman = await cli([...policyArgs, "--human"], {
      hostStore: real,
      probe: fakeProbe(),
    })
    expect(preparedHuman.stdout).toContain("already consumed")
    expect(preparedHuman.stdout).not.toContain("goppi task grant")

    // Host records that no longer verify make the attempt's state unknown: nothing is sealed.
    const records = join(ready.home, ".local/state/goppi/authorizations/records")
    const recordFiles = (await readdir(records, { recursive: true }))
      .filter((name) => name.endsWith("record.json"))
      .map((name) => join(records, name))
    expect(recordFiles).toHaveLength(2)
    await writeFile(recordFiles[0] as string, "{}\n")
    const unknown = await cli(grantArgs, { hostStore: real })
    expect(unknown.code).toBe(3)
    expect(JSON.parse(unknown.stderr).error).toMatchObject({
      code: "authorization_state_unknown",
      next_action: "inspect_host_state",
    })
    await expect(stat(secondGrant)).rejects.toMatchObject({ code: "ENOENT" })
    const unverified = await cli(policyArgs, { hostStore: real, probe: fakeProbe() })
    expect(JSON.parse(unverified.stdout)).toMatchObject({
      attempt: "unknown",
      next_action: "preserve_evidence",
    })
    expect(await readdir(ready.attempts)).toEqual([])
  })

  it("never calls a grant unconsumed or usable where its host records cannot be read", async () => {
    const ready = await grantedTask()
    const { fixture } = ready
    const taskDir = join(fixture.projectRoot, ".goppi/task-world-tasks", fixture.taskId)
    const real = ready.store
    // The policy's own account and host consume the grant; the project claim is never written.
    const sabotaging: typeof real = {
      ...real,
      acquire: async (request) => {
        const result = await real.acquire(request)
        await chmod(taskDir, 0o500)
        return result
      },
    }
    const withKey = {
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }
    const first = await cli(ready.run(), { ...withKey, hostStore: sabotaging })
    await chmod(taskDir, 0o700)
    expect(JSON.parse(first.stderr).error).toMatchObject({
      code: "claim_unrecorded_after_consumption",
      grant_consumed: true,
    })
    expect((await storedLive(fixture.projectRoot, fixture.taskId)).claim).toBeNull()

    // Another host, another account, and this account under a host key that never sealed the
    // policy each read host records that cannot hold its claim: consumption is unknown there.
    const otherHome = await newDirectory("goppi-live-run-home-")
    const otherHost = hostStore(otherHome, { hostIdentity: "host-b" })
    for (const store of [
      otherHost,
      hostStore(otherHome, { account: () => ({ uid: EUID + 1, homedir: otherHome }) }),
      hostStore(otherHome),
    ]) {
      const refused = await cli(ready.run(), { ...withKey, hostStore: store })
      expect(refused).toMatchObject({ code: 3, stdout: "" })
      expect(JSON.parse(refused.stderr).error).toMatchObject({
        code: "host_binding_mismatch",
        grant_consumption: "unknown",
        grant_consumed: null,
        provider_contact: { state: "not_contacted" },
        next_action: "run_on_policy_host",
      })
      const human = await cli(ready.run(["--human"]), { ...withKey, hostStore: store })
      expect(human.stderr).toContain("This run consumed nothing and contacted no provider.")
      expect(human.stderr).toContain("host key the policy was sealed with")
      expect(human.stderr).not.toContain("not consumed")
      expect(human.stderr).not.toContain("stays usable")
      expect(human.stderr).not.toContain("do not reuse")
      expect(
        JSON.parse((await cli(["show", ...ready.base], { hostStore: store })).stdout),
      ).toMatchObject({
        execution_gate: "policy_prepared",
        policy_attempt: "decided_on_policy_host",
      })
    }
    // A refusal there before the binding check cannot tell either, and never forbids the fix.
    await chmod(ready.grantFile, 0o644)
    const readable = await cli(ready.run(), { ...withKey, hostStore: otherHost })
    expect(JSON.parse(readable.stderr).error).toMatchObject({
      code: "grant_file_invalid",
      grant_consumption: "unknown",
      grant_consumed: null,
      next_action: "fix_grant_file",
    })
    const readableHuman = await cli(ready.run(["--human"]), { ...withKey, hostStore: otherHost })
    expect(readableHuman.stderr).toContain("This run consumed nothing and contacted no provider.")
    expect(readableHuman.stderr).not.toContain("do not reuse")
    await chmod(ready.grantFile, 0o600)

    // Every view there leaves the attempt to the records where it was sealed, never available.
    const shown = await cli(["show", ...ready.base], { hostStore: otherHost })
    expect(JSON.parse(shown.stdout)).toMatchObject({
      execution_gate: "policy_prepared",
      policy_attempt: "decided_on_policy_host",
    })
    const shownHuman = await cli(["show", ...ready.base, "--human"], { hostStore: otherHost })
    expect(shownHuman.stdout).toContain("host key that sealed the live policy")
    expect(shownHuman.stdout).not.toContain("admits one fresh attempt")
    const checked = await cli(["check", ...ready.base], { hostStore: otherHost })
    expect(JSON.parse(checked.stdout)).toMatchObject({
      workspace_integrity: "matches_record",
      policy_attempt: "decided_on_policy_host",
      next_action: "run_on_policy_host",
    })
    const result = await cli(["result", ...ready.base], { hostStore: otherHost })
    expect(JSON.parse(result.stdout).view).toMatchObject({
      policy_attempt: "decided_on_policy_host",
    })
    const recovered = await cli(
      ["recover", ...ready.base, "--docker", ready.task.fake.executable],
      { hostStore: otherHost },
    )
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      refusal: "attempt_not_journaled",
      grant_consumption: "unknown",
      grant_consumed: null,
    })
    // An account whose platform keeps no host records reads none of them, either.
    const unsupported = hostStore(otherHome, { platform: "win32" })
    expect(
      JSON.parse((await cli(["show", ...ready.base], { hostStore: unsupported })).stdout),
    ).toMatchObject({ policy_attempt: "decided_on_policy_host" })
    expect(
      JSON.parse((await cli(ready.run(), { ...withKey, hostStore: unsupported })).stderr).error,
    ).toMatchObject({ code: "host_unsupported", grant_consumption: "unknown" })
    expect(await readdir(otherHome)).toEqual([])

    // The policy's own host records still decide, whatever daemon the run observed.
    const otherDaemon = { ...withKey, probe: fakeProbe({ ...DAEMON, engine_id: "another-engine" }) }
    const decided = await cli(ready.run(), { ...otherDaemon, hostStore: real })
    expect(JSON.parse(decided.stderr).error).toMatchObject({
      code: "host_binding_mismatch",
      grant_consumption: "consumed",
      grant_consumed: true,
    })
    // Records there that no longer verify are unknown evidence to preserve, never a run elsewhere.
    const records = join(ready.home, ".local/state/goppi/authorizations/records")
    const recordFiles = (await readdir(records, { recursive: true }))
      .filter((name) => name.endsWith("record.json"))
      .map((name) => join(records, name))
    await writeFile(recordFiles[0] as string, "{}\n")
    const damaged = await cli(ready.run(), { ...otherDaemon, hostStore: real })
    expect(JSON.parse(damaged.stderr).error).toMatchObject({
      code: "host_binding_mismatch",
      grant_consumption: "unknown",
      grant_consumed: null,
      next_action: "preserve_evidence",
    })
    const damagedHuman = await cli(ready.run(["--human"]), { ...otherDaemon, hostStore: real })
    expect(damagedHuman.stderr).toContain("treat it as consumed and never count on it")
    expect(damagedHuman.stderr).not.toContain("This run consumed nothing")
    // A prerequisite to fix keeps its own step, which the unknown never forbids.
    const noKey = await cli(ready.run(["--human"]), {
      probe: fakeProbe(),
      resolveCredential: async () => ({}),
      hostStore: real,
    })
    expect(noKey.stderr).toContain("Refused: no provider credential is configured.")
    expect(noKey.stderr).toContain("never delete, replace or restore host authorization state")
    expect(noKey.stderr).toContain("Next: configure_credential.")
    expect(noKey.stderr).not.toContain("do not reuse")
    expect(await readdir(ready.attempts)).toEqual([])
  })

  it("judges a grant without a live policy only where its claim would be recorded", async () => {
    const ready = await grantedTask()
    const { fixture } = ready
    const withKey = {
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }
    // A project restored from before task policy: the task is there, its live policy is not.
    const taskDir = join(fixture.projectRoot, ".goppi/task-world-tasks", fixture.taskId)
    await rm(join(taskDir, "31-live-execution-policy.json"))
    // The grant's own account and host records judge it from the grant alone; elsewhere none can.
    const own = await cli(ready.run(), { ...withKey, hostStore: ready.store })
    expect(JSON.parse(own.stderr).error).toMatchObject({
      code: "policy_missing",
      grant_consumption: "not_consumed",
      grant_consumed: false,
    })
    const otherHome = await newDirectory("goppi-live-run-home-")
    const otherHost = hostStore(otherHome, { hostIdentity: "host-b" })
    const elsewhere = await cli(ready.run(), { ...withKey, hostStore: otherHost })
    expect(JSON.parse(elsewhere.stderr).error).toMatchObject({
      code: "policy_missing",
      grant_consumption: "unknown",
      grant_consumed: null,
    })
    // A grant file nothing can read names no attempt to judge, on any host.
    await chmod(ready.grantFile, 0o644)
    const unreadable = await cli(ready.run(), { ...withKey, hostStore: ready.store })
    expect(JSON.parse(unreadable.stderr).error).toMatchObject({
      code: "grant_file_invalid",
      grant_consumption: "unknown",
      grant_consumed: null,
      next_action: "fix_grant_file",
    })
    const unreadableHuman = await cli(ready.run(["--human"]), {
      ...withKey,
      hostStore: ready.store,
    })
    expect(unreadableHuman.stderr).toContain("This run consumed nothing and contacted no provider.")
    expect(unreadableHuman.stderr).not.toContain("stays usable")
    expect(await readdir(otherHome)).toEqual([])
  })

  it("never judges a task's attempt by a grant of another policy", async () => {
    const ready = await grantedTask()
    const real = ready.store
    // A grant this account sealed for another policy attempt, which its host records consumed.
    const ownGrant = verifyTaskWorldExecutionGrantV2(
      JSON.parse(await readFile(ready.grantFile, "utf8")),
    )
    const { host_binding_mac: _mac, content_digest: _digest, ...ownBody } = ownGrant
    const otherBody = {
      ...ownBody,
      authorization_id: `grant-${"c".repeat(32)}`,
      policy_digest: `sha256:${"e".repeat(64)}`,
      attempt_id: `pi-${"f".repeat(32)}`,
    }
    const binding = await real.sealGrantBinding(otherBody)
    if (binding.state !== "sealed") throw new Error("the other grant was not sealed")
    const otherGrant = sealTaskWorldExecutionGrantV2({
      ...otherBody,
      host_binding_mac: binding.host_binding_mac,
    })
    expect(
      await real.acquire({
        daemon: DAEMON,
        authorizationId: otherGrant.authorization_id,
        grantDigest: otherGrant.content_digest,
        policyDigest: otherGrant.policy_digest,
        attemptId: otherGrant.attempt_id,
      }),
    ).toMatchObject({ state: "acquired" })
    const otherFile = await privateJson(ready.inputs, otherGrant)
    const run = ready.run().map((arg) => (arg === ready.grantFile ? otherFile : arg))
    const live = {
      hostStore: real,
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }

    // That grant can never claim this task's attempt, which nothing has consumed.
    const refused = await cli(run, live)
    expect(JSON.parse(refused.stderr).error).toMatchObject({
      code: "grant_invalid",
      grant_consumption: "not_consumed",
      grant_consumed: false,
      next_action: "fix_grant_file",
    })
    const human = await cli([...run, "--human"], live)
    expect(human.stderr).toContain("the grant file holds no grant that can claim it")
    expect(human.stderr).not.toContain("already consumed")
    expect(human.stderr).not.toContain("stays usable")
    // Nor is this attempt's own grant once its body changed and its seal no longer verifies.
    const tampered = sealTaskWorldExecutionGrantV2({
      ...ownBody,
      authorized_by: "operator-changed",
      host_binding_mac: ownGrant.host_binding_mac,
    })
    const tamperedFile = await privateJson(ready.inputs, tampered)
    const tamperedRun = ready
      .run(["--human"])
      .map((arg) => (arg === ready.grantFile ? tamperedFile : arg))
    const tamperedHuman = await cli(tamperedRun, live)
    expect(tamperedHuman.stderr).toContain("the grant file holds no grant that can claim it")
    expect(tamperedHuman.stderr).toContain("Next: fix_grant_file.")
    expect(tamperedHuman.stderr).not.toContain("stays usable")
    expect(JSON.parse((await cli(["show", ...ready.base], live)).stdout)).toMatchObject({
      policy_attempt: "available",
    })
  })

  it("lets one of three concurrent runs dispatch and answers every loser as a later run", async () => {
    const ready = await grantedTask()
    const live = {
      hostStore: ready.store,
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
      // No attempt shows here (the fake daemon serves no live pod): losers wait this long.
      claimSettleMs: 10_000,
    }
    const runs = await Promise.all([
      cli(ready.run(), live),
      cli(ready.run(), live),
      cli(ready.run(), live),
    ])
    const outputs = runs.map((run) => JSON.parse(run.stdout === "" ? run.stderr : run.stdout))
    expect(outputs.filter((output) => output.state === "handed_to_owner")).toHaveLength(1)
    const after = JSON.parse((await cli(ready.run(), live)).stderr).error
    expect(after).toMatchObject({ code: "grant_already_claimed", grant_consumption: "consumed" })
    const losers = outputs.filter((value) => "error" in value)
    expect(losers).toHaveLength(2)
    for (const output of losers)
      expect(output.error).toMatchObject({
        code: "grant_already_claimed",
        grant_consumption: "consumed",
        next_action: after.next_action,
      })
  })

  it("meets two runs started together at the claim, never as a host fault", async () => {
    const ready = await grantedTask()
    const live = {
      hostStore: ready.store,
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }
    const { first, release } = await runHoldingVersionProbe(ready, live)
    const arriving = arrivingProbe()
    const second = cli(ready.run(), { ...live, probe: arriving.probe, claimSettleMs: 10_000 })
    await arriving.arrived
    // Past its host check, the second run reaches the same version check and waits for it.
    const early = await Promise.race([
      second.then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 1_500)),
    ])
    expect(early).toBe("waiting")
    await release()
    const outputs = (await Promise.all([first, second])).map((run) =>
      JSON.parse(run.stdout === "" ? run.stderr : run.stdout),
    )
    expect(outputs.filter((output) => output.state === "handed_to_owner")).toHaveLength(1)
    const losers = outputs.filter((output) => "error" in output)
    expect(losers).toHaveLength(1)
    // Refused at the claim, and told what a run that came after the claim is told.
    const after = JSON.parse((await cli(ready.run(), live)).stderr).error
    expect(losers[0].error).toMatchObject({
      code: "grant_already_claimed",
      grant_consumption: "consumed",
      next_action: after.next_action,
    })
    expect(probeCreates(await ready.task.fake.calls())).toBe(1)
  })

  it("answers a run that lost the claim mid-acquisition as a later run would", async () => {
    const ready = await grantedTask()
    const withKey = {
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }
    // The winner stops between its two host records until the loser has lost to them.
    let recorded = () => {}
    const firstRecord = new Promise<void>((resolve) => {
      recorded = resolve
    })
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const winnerStore = hostStore(ready.home, {
      afterFirstRecord: async () => {
        recorded()
        await released
      },
    })
    const loserBase = hostStore(ready.home)
    let lost = () => {}
    const loserAcquired = new Promise<void>((resolve) => {
      lost = resolve
    })
    const loserStore: TaskWorldHostAuthorizationStore = {
      ...loserBase,
      acquire: async (request) => {
        const result = await loserBase.acquire(request)
        lost()
        return result
      },
    }
    const winner = cli(ready.run(), { ...withKey, hostStore: winnerStore })
    await firstRecord
    const loser = cli(ready.run(), { ...withKey, hostStore: loserStore, claimSettleMs: 10_000 })
    await loserAcquired
    release()
    const [won, refused] = await Promise.all([winner, loser])
    expect(JSON.parse(won.stdout).state).toBe("handed_to_owner")
    const later = await cli(ready.run(), { ...withKey, hostStore: hostStore(ready.home) })
    const laterError = JSON.parse(later.stderr).error
    expect(laterError).toMatchObject({
      code: "grant_already_claimed",
      grant_consumption: "consumed",
    })
    // The winner consumed the grant (`grant_consumed` says so of the grant, not of this run), and the
    // loser is told what a run that came after the claim is told.
    expect(refused.code).toBe(3)
    expect(JSON.parse(refused.stderr).error).toMatchObject({
      code: "grant_already_claimed",
      grant_consumption: "consumed",
      grant_consumed: true,
      provider_contact: { state: "not_contacted" },
      next_action: laterError.next_action,
    })
  })

  it("answers a loser whose settled judgment cannot be read as its claim decision would", async () => {
    const ready = await grantedTask()
    const withKey = {
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }
    // The winner stops between its two host records until the loser has lost to them.
    let recorded = () => {}
    const firstRecord = new Promise<void>((resolve) => {
      recorded = resolve
    })
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const winnerStore = hostStore(ready.home, {
      afterFirstRecord: async () => {
        recorded()
        await released
      },
    })
    const loserBase = hostStore(ready.home)
    let lost = () => {}
    const loserAcquired = new Promise<void>((resolve) => {
      lost = resolve
    })
    // After it lost, the first reading of its host records fails, as an unreadable disk would.
    let lostAlready = false
    let failed = false
    const loserStore: TaskWorldHostAuthorizationStore = {
      ...loserBase,
      acquire: async (request) => {
        const result = await loserBase.acquire(request)
        lostAlready = true
        lost()
        return result
      },
      inspect: async (request) => {
        if (lostAlready && !failed) {
          failed = true
          throw Object.assign(new Error("EIO"), { code: "EIO" })
        }
        return loserBase.inspect(request)
      },
    }
    const winner = cli(ready.run(), { ...withKey, hostStore: winnerStore })
    await firstRecord
    const loser = cli(ready.run(), { ...withKey, hostStore: loserStore, claimSettleMs: 50 })
    await loserAcquired
    release()
    const [won, refused] = await Promise.all([winner, loser])
    expect(JSON.parse(won.stdout).state).toBe("handed_to_owner")
    expect(failed).toBe(true)
    // Not its first claim refusal: what step 2 answers when the decision cannot be read.
    expect(refused.code).toBe(3)
    expect(JSON.parse(refused.stderr).error.code).toBe("execution_evidence_invalid")
  })

  it("answers the run of another grant for the same policy that lost as a later run of it", async () => {
    const ready = await grantedTask()
    const authorizationFile = await privateJson(ready.inputs, {
      schema: "goppi.task_world_execution_authorization_input.v1",
      operator_label: "operator-declared-2",
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      max_gateway_requests: 4,
      max_reported_cost_usd: 0.2,
      accepts_unverified_local_review: true,
      reported_cost_is_not_provider_billing_cap: true,
    })
    const otherGrant = join(ready.inputs, "grant-2.json")
    const sealed = await cli(
      [
        "grant",
        ...ready.base,
        "--authorization-file",
        authorizationFile,
        "--grant-out",
        otherGrant,
      ],
      { hostStore: ready.store },
    )
    expect(sealed.code).toBe(0)
    const runs = {
      [ready.grantFile]: ready.run(),
      [otherGrant]: ready.run().map((arg) => (arg === ready.grantFile ? otherGrant : arg)),
    }
    const live = {
      hostStore: ready.store,
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
      // No attempt shows here (the fake daemon serves no live pod): the loser waits this long, well
      // past the winner's project claim.
      claimSettleMs: 3_000,
    }
    const [first, second] = await Promise.all([
      cli(runs[ready.grantFile] ?? [], live),
      cli(runs[otherGrant] ?? [], live),
    ])
    const outcomes = [
      { grant: ready.grantFile, run: first },
      { grant: otherGrant, run: second },
    ]
    // One run was handed to the owner (its JSON on stdout); the other was refused (on stderr).
    expect(outcomes.filter(({ run }) => run.stdout !== "")).toHaveLength(1)
    const loser = outcomes.find(({ run }) => run.stdout === "")
    expect(loser).toBeDefined()
    const answered = (run: Readonly<{ code: number; stderr: string }>) => {
      const { code, grant_consumption, attempt_id, provider_contact, next_action } = JSON.parse(
        run.stderr,
      ).error
      return { exit: run.code, code, grant_consumption, attempt_id, provider_contact, next_action }
    }
    // Whichever grant won, the other's run is told what a run of that grant started later is told:
    // the policy's attempt belongs to another grant, never a host fault.
    const later = await cli(runs[loser?.grant ?? ""] ?? [], live)
    expect(answered(later).code).toBe("grant_conflict")
    expect(answered(loser?.run ?? later)).toEqual(answered(later))
  })

  it("waits before answering a run whose claim finds another grant's project claim", async () => {
    const ready = await grantedTask()
    const authorizationFile = await privateJson(ready.inputs, {
      schema: "goppi.task_world_execution_authorization_input.v1",
      operator_label: "operator-declared-2",
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      max_gateway_requests: 4,
      max_reported_cost_usd: 0.2,
      accepts_unverified_local_review: true,
      reported_cost_is_not_provider_billing_cap: true,
    })
    const otherGrant = join(ready.inputs, "grant-2.json")
    const sealed = await cli(
      [
        "grant",
        ...ready.base,
        "--authorization-file",
        authorizationFile,
        "--grant-out",
        otherGrant,
      ],
      { hostStore: ready.store },
    )
    expect(sealed.code).toBe(0)
    const otherRun = ready.run().map((arg) => (arg === ready.grantFile ? otherGrant : arg))
    const withKey = { resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }) }
    // The other grant's run passes its own claim decision, then holds at its host check until this
    // grant's run has recorded its project claim; this run starts its own host check only after
    // that. The other run's claim then meets this run's project claim.
    let arrive = () => {}
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve
    })
    const innerHeld = fakeProbe()
    let released = 0
    const heldProbe = vi.fn<TaskWorldLiveHostProbe>(async (...args) => {
      arrive()
      while ((await storedLive(ready.fixture.projectRoot, ready.fixture.taskId)).claim === null)
        await new Promise((resolve) => setTimeout(resolve, 50))
      released = performance.now()
      return innerHeld(...args)
    })
    const innerWinner = fakeProbe()
    const winnerProbe = vi.fn<TaskWorldLiveHostProbe>(async (...args) => {
      await arrived
      return innerWinner(...args)
    })
    // Well above the rest of its run after the host check (under two seconds here), so only the wait
    // can take it this long.
    const settleMs = 6_000
    let answeredAt = 0
    const [won, lost] = await Promise.all([
      cli(ready.run(), { ...withKey, hostStore: ready.store, probe: winnerProbe }),
      cli(otherRun, {
        ...withKey,
        hostStore: ready.store,
        probe: heldProbe,
        claimSettleMs: settleMs,
      }).then((run) => {
        answeredAt = performance.now()
        return run
      }),
    ])
    expect(JSON.parse(won.stdout).state).toBe("handed_to_owner")
    // Its claim was refused for another grant's claim, which it waited out like any contention,
    // and it then answered as a run of its grant started later is answered.
    expect(answeredAt - released).toBeGreaterThanOrEqual(settleMs)
    const later = await cli(otherRun, { ...withKey, hostStore: ready.store, probe: fakeProbe() })
    const answer = (run: Readonly<{ code: number; stderr: string }>) => {
      const { code, grant_consumption, next_action } = JSON.parse(run.stderr).error
      return { exit: run.code, code, grant_consumption, next_action }
    }
    expect(answer(later).code).toBe("grant_conflict")
    expect(answer(lost)).toEqual(answer(later))
  })

  it("stops a run waiting for another run's version check as interrupted, unconsumed", async () => {
    const ready = await grantedTask()
    const live = {
      hostStore: ready.store,
      probe: fakeProbe(),
      resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
    }
    const { first, release } = await runHoldingVersionProbe(ready, live)
    const arriving = arrivingProbe()
    let interrupt: (() => void) | undefined
    const stderr: string[] = []
    const second = runTaskCli(ready.run(), {
      cwd: "/",
      stdout: () => undefined,
      stderr: (text) => stderr.push(text),
      live: { ...live, probe: arriving.probe },
      signalSource: {
        on: (signal, listener) => {
          if (signal === "SIGINT") interrupt = listener
        },
        off: () => undefined,
      },
    })
    await arriving.arrived
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    // Ctrl-C while it waits: nothing was claimed or decided, so the run says only that.
    expect(interrupt).toBeDefined()
    interrupt?.()
    expect(await second).toBe(130)
    // A notice that the run is stopping comes first; the refusal is the JSON after it.
    const output = stderr.join("")
    expect(JSON.parse(output.slice(output.indexOf("{")))).toMatchObject({
      error: { code: "interrupted", grant_consumption: "not_consumed", next_action: "run_again" },
    })
    await release()
    expect(JSON.parse((await first).stdout).state).toBe("handed_to_owner")
    expect(probeCreates(await ready.task.fake.calls())).toBe(1)
  })

  it("settles a signal after the claim: the grant stays consumed and the exit is 130", async () => {
    const ready = await grantedTask()
    const listeners: Array<() => void> = []
    const real = ready.store
    const signalling: typeof real = {
      ...real,
      acquire: async (request) => {
        const result = await real.acquire(request)
        for (const listener of listeners) listener()
        return result
      },
    }
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runTaskCli(ready.run(), {
      cwd: "/",
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      live: {
        hostStore: signalling,
        probe: fakeProbe(),
        resolveCredential: async () => ({ ZAI_API_KEY: SYNTHETIC_KEY }),
      },
      signalSource: {
        on: (signal, listener) => {
          if (signal === "SIGINT") listeners.push(listener)
        },
        off: () => undefined,
      },
    })
    expect(code).toBe(130)
    expect(stderr.join("")).toContain("Stopping the live attempt")
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      state: "handed_to_owner",
      grant_consumption: "consumed",
      provider_contact: { state: "not_contacted" },
      attempt: { gate: "grant_claimed_not_started" },
    })
    expect((await storedLive(ready.fixture.projectRoot, ready.fixture.taskId)).claim).not.toBeNull()
  })
})

/**
 * The verified acceptance an evaluation threads into its attempt read, reduced to the fields the
 * read checks against the policy before it trusts the record: its task, test and calibration.
 */
function verifiedAcceptanceFor(
  bound: Readonly<{ task_id: string; test_id: string; calibration_result_digest: string }>,
): VerifiedAcceptanceRead {
  return {
    acceptance: {
      task_id: bound.task_id,
      test_id: bound.test_id,
      attempt_id: `acc-${"a".repeat(32)}`,
    },
    candidate: {
      schema: "goppi.task_world_acceptance_candidate.v2",
      task_id: bound.task_id,
      test_id: bound.test_id,
    },
    calibration: { result: { content_digest: bound.calibration_result_digest } },
    journals: new Map(),
    namespace_identity: { test: null, task: null },
    snapshot_digest: `sha256:${"b".repeat(64)}`,
  } as unknown as VerifiedAcceptanceRead
}

describePosix("an evaluation's verified acceptance on a live task", { timeout: 180_000 }, () => {
  it("hands a bound acceptance to the live evaluation, which refuses it before the attempt is recorded", async () => {
    const { fixture, store } = await grantedTask()
    const live = await storedLive(fixture.projectRoot, fixture.taskId)
    if (live.policy === null) throw new Error("the granted task stores its live policy")
    const options = { hostStore: store }
    const alone = await readTaskWorldExecutionAttempt(
      fixture.projectRoot,
      fixture.taskId,
      Date.now(),
      options,
    )
    expect(alone.gate).not.toBe("execution_evidence_invalid")
    // The live evaluation checks the acceptance against the live policy and, as on the fixture
    // path, holds any acceptance before the attempt is recorded to be another attempt's. The
    // state names the live attempt, never the acceptance run. A recorded live attempt that
    // reads it as bound is covered by the real-daemon live-run test.
    const read = await readTaskWorldExecutionAttemptWithAcceptance(
      fixture.projectRoot,
      fixture.taskId,
      verifiedAcceptanceFor(live.policy),
      Date.now(),
      options,
    )
    expect(read.gate).toBe("execution_evidence_invalid")
    expect(read.attempt_id).toBe(live.policy.attempt_id)
  })

  it.each([
    ["task", { task_id: "task-ffffffffffffffffffffffffffffffff" }],
    ["test", { test_id: "test-ffffffffffffffffffffffffffffffff" }],
  ] as const)(
    "reads an acceptance of another %s as invalid evidence under the live attempt's ID",
    async (_kind, change) => {
      const { fixture, store } = await grantedTask()
      const live = await storedLive(fixture.projectRoot, fixture.taskId)
      if (live.policy === null) throw new Error("the granted task stores its live policy")
      const read = await readTaskWorldExecutionAttemptWithAcceptance(
        fixture.projectRoot,
        fixture.taskId,
        verifiedAcceptanceFor({ ...live.policy, ...change }),
        Date.now(),
        { hostStore: store },
      )
      expect(read.gate).toBe("execution_evidence_invalid")
      expect(read.attempt_id).toBe(live.policy.attempt_id)
    },
  )

  it("reads an acceptance on a task with neither a fixture nor a live policy as invalid", async () => {
    const { fixture } = await snapshotTask()
    const read = await readTaskWorldExecutionAttemptWithAcceptance(
      fixture.projectRoot,
      fixture.taskId,
      verifiedAcceptanceFor({
        task_id: fixture.taskId,
        test_id: fixture.testId,
        calibration_result_digest: `sha256:${"c".repeat(64)}`,
      }),
      Date.now(),
      { hostStore: hostStore(await newDirectory("goppi-live-run-home-")) },
    )
    expect(read.gate).toBe("execution_evidence_invalid")
    expect(read.attempt_id).toBeNull()
  })
})
