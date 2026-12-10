import { fork } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it } from "vitest"

import {
  claimTaskWorldExecutionGrantV2,
  prepareTaskWorldExecutionPolicy,
  type TaskWorldExecutionClaimV2Result,
} from "../../src/application/task-world/execution-policy.js"
import { GLM_CODING_PLAN_URL } from "../../src/contracts/pi-provider.js"
import { taskWorldExecutionInstructionDigest } from "../../src/contracts/task-world-execution.js"
import {
  sealTaskWorldExecutionGrantV2,
  sealTaskWorldExecutionPolicyV3,
  TASK_WORLD_LIVE_MODEL,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  type TaskWorldExecutionGrantV2,
  type TaskWorldExecutionPolicyV3,
  type TaskWorldLiveExecutionPolicy,
} from "../../src/contracts/task-world-execution-v2.js"
import { taskWorldHostAuthorizationKeys } from "../../src/contracts/task-world-host-authorization.js"
import { createTaskWorldTaskFileManifest } from "../../src/contracts/task-world-task.js"
import { openTaskWorldAcceptanceStore } from "../../src/runtime/task-world-acceptance-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import {
  openTaskWorldHostAuthorizationStore,
  type TaskWorldHostAuthorizationObservation,
  type TaskWorldHostAuthorizationStore,
} from "../../src/runtime/task-world-host-authorization-store.js"
import { openTaskWorldTaskStore } from "../../src/runtime/task-world-task-store.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  GATEWAY_IMAGE,
  PI_IMAGE,
  registerExecutionRoot,
  registerExecutionWorker,
  snapshotTask,
} from "./execution-run-fixture.js"
import { writeHistoricalLivePolicyV2 } from "./live-policy-history-fixture.js"

const WORKER = new URL("./live-claim-worker.ts", import.meta.url)
const EUID = process.geteuid?.() ?? 0
const DAEMON = { context_name: "desktop-linux", engine_id: "engine-a" }
const LEAF = [".local", "state", "goppi", "authorizations"]
const describePosix = process.platform === "win32" ? describe.skip : describe

afterEach(cleanupExecutionFixtures)
afterAll(disposeExecutionSnapshot)

type Project = Readonly<{ projectRoot: string; taskId: string; testId: string; root: string }>

async function newHome(): Promise<string> {
  const home = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-live-claim-home-"))
  registerExecutionRoot(home)
  return home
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

async function readyProject(): Promise<Project> {
  const { fixture } = await snapshotTask()
  return fixture
}

async function publishLivePolicy(
  project: Project,
  home: string,
): Promise<TaskWorldLiveExecutionPolicy> {
  const policy = await sealLivePolicy(project, home)
  await (await openTaskWorldExecutionStore(project.projectRoot, project.taskId)).publishLivePolicy(
    policy,
  )
  return policy
}

/** A live policy for the ready task, MAC-bound by `home`'s host key as preparation would. */
async function sealLivePolicy(project: Project, home: string): Promise<TaskWorldExecutionPolicyV3> {
  const { projectRoot, taskId, testId } = project
  const task = await (await openTaskWorldTaskStore(projectRoot, taskId)).inspect()
  const acceptance = await (
    await openTaskWorldAcceptanceStore(projectRoot, taskId, testId)
  ).inspect()
  const calibration = await (
    await openTaskWorldCalibrationStore(projectRoot, taskId, testId)
  ).inspect()
  if (
    task?.created == null ||
    task.fileReview === null ||
    acceptance.candidate === null ||
    acceptance.seal === null ||
    calibration.result === null
  )
    throw new Error("fixture task is not ready")
  const observed = hostStore(home).observeBinding(DAEMON)
  if (observed.state !== "observed") throw new Error("unsupported host")
  const body = {
    schema: "goppi.task_world_execution_policy.v3",
    task_id: taskId,
    test_id: testId,
    attempt_id: `pi-${randomBytes(16).toString("hex")}`,
    task_intent_digest: task.intent.content_digest,
    task_created_digest: task.created.content_digest,
    file_review_digest: task.fileReview.content_digest,
    selected_file_manifest_digest: createTaskWorldTaskFileManifest(task.intent, task.created)
      .content_digest,
    workspace_content_digest: task.created.workspace.content_digest,
    workspace_binding_digest: task.created.workspace.workspace_binding_digest,
    acceptance_candidate_digest: acceptance.candidate.content_digest,
    acceptance_seal_digest: acceptance.seal.content_digest,
    calibration_result_digest: calibration.result.content_digest,
    instruction_digest: taskWorldExecutionInstructionDigest(task.intent),
    allowed_write_paths: task.intent.selected_files.map((file) => file.path).sort(),
    allowed_new_paths: [] as string[],
    pi_image_repo_digest: PI_IMAGE,
    gateway_image_repo_digest: GATEWAY_IMAGE,
    pi_version_claim: "declared_1_5_0_unverified",
    image_identity: "declared_unverified",
    tool_policy: "pi_1_5_0_local_tools_v1",
    max_fresh_pi_attempts: 1,
    max_gateway_requests: 4,
    max_gateway_request_bytes: 64 * 1024,
    max_output_tokens: 256,
    workload_timeout_ms: 60_000,
    max_reported_cost_usd: 0.25,
    reported_cost_is_not_provider_billing_cap: true,
    independent_acceptance: "local_controls_unverified",
    merge_authority: "none",
    provider: "zai_coding_plan",
    endpoint: GLM_CODING_PLAN_URL,
    model: TASK_WORLD_LIVE_MODEL,
    candidate_uid: 61_000,
    candidate_gid: 61_000,
    workspace_layout: "docker_tmpfs_volume_v1",
    workspace_limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
    network_profile: "internal_gateway_connect_relay_v1",
    egress_authority: "api.z.ai:443",
    gateway_credential_name: "ZAI_API_KEY",
    gateway_source_digest: `sha256:${"1".repeat(64)}`,
    relay_source_digest: `sha256:${"2".repeat(64)}`,
    host_binding: observed.binding,
  } as const
  const sealed = await hostStore(home).sealPolicyBinding(body)
  if (sealed.state !== "sealed") throw new Error(`policy not sealed: ${sealed.state}`)
  return sealTaskWorldExecutionPolicyV3({ ...body, host_binding_mac: sealed.host_binding_mac })
}

async function liveGrant(
  policy: TaskWorldLiveExecutionPolicy,
  home: string,
): Promise<TaskWorldExecutionGrantV2> {
  const now = Date.now()
  const body = {
    schema: "goppi.task_world_execution_grant.v2",
    task_id: policy.task_id,
    attempt_id: policy.attempt_id,
    policy_digest: policy.content_digest,
    authorization_id: `grant-${randomBytes(16).toString("hex")}`,
    authorized_by: "operator-declared",
    authorized_at: new Date(now - 60_000).toISOString(),
    expires_at: new Date(now + 60 * 60_000).toISOString(),
    max_gateway_requests: policy.max_gateway_requests,
    max_reported_cost_usd: policy.max_reported_cost_usd,
    provenance: "operator_declared_unverified",
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
    host_binding: policy.host_binding,
  } as const
  const sealed = await hostStore(home).sealGrantBinding(body)
  if (sealed.state !== "sealed") throw new Error(`grant not sealed: ${sealed.state}`)
  return sealTaskWorldExecutionGrantV2({ ...body, host_binding_mac: sealed.host_binding_mac })
}

function claim(
  project: Project,
  grant: TaskWorldExecutionGrantV2,
  store: TaskWorldHostAuthorizationStore,
  daemon = DAEMON,
): Promise<TaskWorldExecutionClaimV2Result> {
  return claimTaskWorldExecutionGrantV2(
    { project_root: project.projectRoot, task_id: project.taskId, grant, daemon },
    store,
  )
}

/**
 * Puts back the project's copy from before its claim: its live policy without the grant and claim.
 * A copy at another path cannot stand in, because its Docker calibration evidence is bound to the
 * project path's scope and no longer reads there; the host records have no path in their keys.
 */
async function restorePreClaimCopy(project: Project): Promise<void> {
  const task = join(project.projectRoot, ".goppi/task-world-tasks", project.taskId)
  for (const name of ["36-live-execution-grant.json", "41-live-execution-claim.json"])
    await rm(join(task, name))
}

async function liveRecords(project: Project): Promise<string[]> {
  const names = await readdir(join(project.projectRoot, ".goppi/task-world-tasks", project.taskId))
  return names.filter((name) => /^3[16]-live-|^41-live-/u.test(name)).sort()
}

function hostRequest(policy: TaskWorldLiveExecutionPolicy, grant: TaskWorldExecutionGrantV2) {
  return {
    daemon: DAEMON,
    authorizationId: grant.authorization_id,
    grantDigest: grant.content_digest,
    policyDigest: policy.content_digest,
    attemptId: policy.attempt_id,
  }
}

/** A refusal this call reached without consuming the grant itself. */
const refused = (refusal: string, host_state?: Readonly<Record<string, string>>) => ({
  state: "refused",
  refusal,
  grant_consumed: false,
  ...(host_state === undefined ? {} : { host_state }),
})

// The first test calibrates this file's task snapshot.
describePosix("live task-world grant claim", { timeout: 120_000 }, () => {
  it("claims a live grant once, citing both host records, and refuses every later claim", async () => {
    const project = await readyProject()
    const home = await newHome()
    const policy = await publishLivePolicy(project, home)
    const grant = await liveGrant(policy, home)

    const result = await claim(project, grant, hostStore(home))
    expect(result.state).toBe("claimed")
    if (result.state !== "claimed") return
    expect(result.claim).toMatchObject({
      schema: "goppi.task_world_execution_claim.v2",
      policy_digest: policy.content_digest,
      grant_digest: grant.content_digest,
      state: "consumed_before_dispatch",
      dispatch_authority: "not_granted_by_claim",
    })
    expect(await hostStore(home).inspect(hostRequest(policy, grant))).toEqual({
      state: "already_consumed",
    })
    // The receipt names the two records this claim's acquisition created.
    const recordDigests = await Promise.all(
      taskWorldHostAuthorizationKeys({
        authorization_id: grant.authorization_id,
        grant_digest: grant.content_digest,
        policy_digest: policy.content_digest,
        attempt_id: policy.attempt_id,
      }).map(async ({ key_kind, key_digest }) => {
        const hex = key_digest.slice("sha256:".length)
        const path = join(home, ...LEAF, "records", hex.slice(0, 2), hex, "record.json")
        const record = JSON.parse(await readFile(path, "utf8")) as { content_digest: string }
        return [`${key_kind}_record_digest`, record.content_digest] as const
      }),
    )
    expect(result.claim.host_authorization).toEqual(Object.fromEntries(recordDigests))

    expect(await claim(project, grant, hostStore(home))).toEqual(refused("grant_already_claimed"))
    // The v1 records are untouched: a live claim never writes a fixture policy, grant or claim.
    const stored = await (
      await openTaskWorldExecutionStore(project.projectRoot, project.taskId)
    ).inspect()
    expect(stored).toEqual({ policy: null, grant: null, claim: null })
    expect(await liveRecords(project)).toEqual([
      "31-live-execution-policy.json",
      "36-live-execution-grant.json",
      "41-live-execution-claim.json",
    ])
  })

  it("lets a restored pre-claim copy claim nothing the host scope already consumed", async () => {
    const project = await readyProject()
    const home = await newHome()
    const policy = await publishLivePolicy(project, home)
    const grant = await liveGrant(policy, home)
    expect(await claim(project, grant, hostStore(home))).toMatchObject({ state: "claimed" })
    await restorePreClaimCopy(project)
    expect(await claim(project, grant, hostStore(home))).toEqual(refused("grant_already_claimed"))
    // A newly generated grant for the same policy attempt is another authorization of it.
    expect(await claim(project, await liveGrant(policy, home), hostStore(home))).toEqual(
      refused("authorization_state_unknown", { cause: "record_conflict" }),
    )
    expect(await liveRecords(project)).toEqual(["31-live-execution-policy.json"])
  })

  it("lets one of two processes with different grants claim the policy attempt", async () => {
    const project = await readyProject()
    const home = await newHome()
    const policy = await publishLivePolicy(project, home)
    const grants = [await liveGrant(policy, home), await liveGrant(policy, home)]
    const workers = grants.map((grant) => {
      const worker = fork(
        WORKER,
        [
          home,
          JSON.stringify({
            project_root: project.projectRoot,
            task_id: project.taskId,
            grant,
            daemon: DAEMON,
          }),
        ],
        { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] },
      )
      registerExecutionWorker(worker)
      return worker
    })
    const next = (worker: (typeof workers)[number], type: string) =>
      new Promise<TaskWorldExecutionClaimV2Result>((resolve, reject) => {
        worker.once("exit", (code) => reject(new Error(`worker exited ${code} before ${type}`)))
        worker.on("message", (value: { type: string; result: TaskWorldExecutionClaimV2Result }) => {
          if (value.type === type) resolve(value.result)
        })
      })
    await Promise.all(workers.map((worker) => next(worker, "ready")))
    const results = workers.map((worker) => next(worker, "result"))
    for (const worker of workers) worker.send({ type: "go" })
    const settled = await Promise.all(results)
    expect(settled.filter(({ state }) => state === "claimed")).toHaveLength(1)
    expect(settled.filter(({ state }) => state !== "claimed")).toEqual([
      refused("authorization_state_unknown", { cause: "record_conflict" }),
    ])
    const stored = await (
      await openTaskWorldExecutionStore(project.projectRoot, project.taskId)
    ).inspectV2()
    const winner = grants[settled.findIndex(({ state }) => state === "claimed")]
    expect(stored.claim?.grant_digest).toBe(winner?.content_digest)
  })

  it("refuses another daemon, host or operator before any host record", async () => {
    const project = await readyProject()
    const home = await newHome()
    const policy = await publishLivePolicy(project, home)
    const grant = await liveGrant(policy, home)
    expect(
      await claim(project, grant, hostStore(home), { ...DAEMON, engine_id: "engine-b" }),
    ).toEqual(refused("host_binding_mismatch"))
    expect(await claim(project, grant, hostStore(home, { hostIdentity: "renamed" }))).toEqual(
      refused("host_binding_mismatch"),
    )
    // The same policy and grant copied to another operator account: its UID and key differ.
    const otherHome = await newHome()
    expect(
      await claim(
        project,
        grant,
        hostStore(otherHome, { account: () => ({ uid: EUID + 1, homedir: otherHome }) }),
      ),
    ).toEqual(refused("host_binding_mismatch"))
    expect(await readdir(otherHome)).toEqual([])
    // A key directory and nothing else: no record was published.
    expect(await readdir(join(home, ...LEAF))).toEqual(["key"])
    expect(await liveRecords(project)).toEqual(["31-live-execution-policy.json"])
    expect(await claim(project, grant, hostStore(home))).toMatchObject({ state: "claimed" })
  })

  it("refuses damaged host state before writing the project claim", async () => {
    const project = await readyProject()
    const home = await newHome()
    const policy = await publishLivePolicy(project, home)
    const grant = await liveGrant(policy, home)
    expect(await claim(project, grant, hostStore(home))).toMatchObject({ state: "claimed" })
    await restorePreClaimCopy(project)
    const [first] = taskWorldHostAuthorizationKeys({
      authorization_id: grant.authorization_id,
      grant_digest: grant.content_digest,
      policy_digest: policy.content_digest,
      attempt_id: policy.attempt_id,
    })
    const hex = (first?.key_digest ?? "").slice("sha256:".length)
    await writeFile(join(home, ...LEAF, "records", hex.slice(0, 2), hex, "record.json"), "{\n")
    expect(await claim(project, grant, hostStore(home))).toEqual(
      refused("authorization_state_unknown", { cause: "record_invalid" }),
    )
    expect(await liveRecords(project)).toEqual(["31-live-execution-policy.json"])

    // A damaged host key refuses before the decision and names the key to inspect.
    await writeFile(join(home, ...LEAF, "key", "host-binding.key"), "ab\n")
    expect(await claim(project, grant, hostStore(home))).toEqual(
      refused("authorization_state_unknown", {
        cause: "key_unavailable",
        location: [...LEAF, "key", "host-binding.key"].join("/"),
      }),
    )
  })

  it("keeps a grant consumed when the project claim fails after the host acquisition", async () => {
    const project = await readyProject()
    const home = await newHome()
    const policy = await publishLivePolicy(project, home)
    const grant = await liveGrant(policy, home)
    const claimPath = join(
      project.projectRoot,
      ".goppi/task-world-tasks",
      project.taskId,
      "41-live-execution-claim.json",
    )
    const real = hostStore(home)
    const faulted: TaskWorldHostAuthorizationStore = {
      ...real,
      acquire: async (request) => {
        const result = await real.acquire(request)
        // The project claim cannot be published where a directory stands.
        await mkdir(claimPath)
        return result
      },
    }
    const result = await claim(project, grant, faulted)
    expect(result).toEqual({
      state: "refused",
      refusal: "claim_unrecorded_after_consumption",
      grant_consumed: true,
      host_authorization: {
        authorization_id_record_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        policy_attempt_record_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      },
      failure_code: expect.stringMatching(/^[A-Z][A-Z0-9_]*$/u),
    })
    expect(await real.inspect(hostRequest(policy, grant))).toEqual({ state: "already_consumed" })
    await rm(claimPath, { recursive: true })
    // The project recorded nothing, yet the host records keep the grant consumed.
    expect(await liveRecords(project)).toEqual(["31-live-execution-policy.json"])
    for (let retry = 0; retry < 2; retry += 1)
      expect(await claim(project, grant, real)).toEqual(refused("grant_already_claimed"))
    await expect(lstat(claimPath)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rechecks task readiness before touching host state", async () => {
    const project = await readyProject()
    const home = await newHome()
    const policy = await publishLivePolicy(project, home)
    const grant = await liveGrant(policy, home)
    const task = await (await openTaskWorldTaskStore(project.projectRoot, project.taskId)).inspect()
    const selected = task?.intent.selected_files[0]?.path
    if (task === null || selected === undefined) throw new Error("fixture task has no file")
    await appendFile(join(task.intent.workspace_path, selected), "// edited after review\n")
    expect(await claim(project, grant, hostStore(home))).toEqual(refused("task_not_ready"))
    expect(await hostStore(home).inspect(hostRequest(policy, grant))).toEqual({
      state: "not_consumed",
    })
  })

  it("never claims the grant of a retired glm-5.3 policy and consumes nothing", async () => {
    const project = await readyProject()
    const home = await newHome()
    const policy = await writeHistoricalLivePolicyV2({
      ...project,
      piImage: PI_IMAGE,
      gatewayImage: GATEWAY_IMAGE,
      hostStore: hostStore(home),
      daemon: DAEMON,
    })
    const grant = await liveGrant(policy, home)
    expect(await claim(project, grant, hostStore(home))).toEqual(refused("policy_model_retired"))
    expect(await hostStore(home).inspect(hostRequest(policy, grant))).toEqual({
      state: "not_consumed",
    })
    // The store's own write decision refuses it too, whatever a caller acquired before.
    const observed = hostStore(home).observeBinding(DAEMON)
    const verifier = await hostStore(home).verifyBinding()
    if (observed.state !== "observed" || verifier.state !== "ready") throw new Error("host")
    const store = await openTaskWorldExecutionStore(project.projectRoot, project.taskId)
    await expect(
      store.claimGrantV2({
        grant,
        hostAuthorization: {
          authorization_id_record_digest: `sha256:${"3".repeat(64)}`,
          policy_attempt_record_digest: `sha256:${"4".repeat(64)}`,
        },
        observed: observed.binding,
        verifyHostBindingMac: verifier.verify,
        nowMs: Date.now(),
      }),
    ).rejects.toThrow("TASK_WORLD_EXECUTION_POLICY_MODEL_RETIRED")
    expect(await liveRecords(project)).toEqual(["31-live-execution-policy.json"])
  })

  it("never claims a live grant through a fixture policy", async () => {
    const project = await readyProject()
    const home = await newHome()
    await prepareTaskWorldExecutionPolicy({
      project_root: project.projectRoot,
      task_id: project.taskId,
      test_id: project.testId,
      pi_image_repo_digest: PI_IMAGE,
      gateway_image_repo_digest: GATEWAY_IMAGE,
      model: "glm-5.3",
      max_gateway_requests: 4,
      max_gateway_request_bytes: 64 * 1024,
      max_output_tokens: 256,
      workload_timeout_ms: 60_000,
      max_reported_cost_usd: 0.25,
    })
    const policy = await sealLivePolicy(project, home)
    const store = await openTaskWorldExecutionStore(project.projectRoot, project.taskId)
    await expect(store.publishLivePolicy(policy)).rejects.toThrow(
      "TASK_WORLD_EXECUTION_POLICY_CONFLICT",
    )
    const grant = await liveGrant(policy, home)
    expect(await claim(project, grant, hostStore(home))).toEqual(refused("policy_missing"))
    expect(await hostStore(home).inspect(hostRequest(policy, grant))).toEqual({
      state: "not_consumed",
    })
  })

  it("refuses a fixture policy beside a live one: a task reserves one attempt", async () => {
    const project = await readyProject()
    const home = await newHome()
    const live = await publishLivePolicy(project, home)
    const prepare = () =>
      prepareTaskWorldExecutionPolicy({
        project_root: project.projectRoot,
        task_id: project.taskId,
        test_id: project.testId,
        pi_image_repo_digest: PI_IMAGE,
        gateway_image_repo_digest: GATEWAY_IMAGE,
        model: "glm-5.3",
        max_gateway_requests: 4,
        max_gateway_request_bytes: 64 * 1024,
        max_output_tokens: 256,
        workload_timeout_ms: 60_000,
        max_reported_cost_usd: 0.25,
      })
    await expect(prepare()).rejects.toMatchObject({
      name: "TaskWorldExecutionPolicyError",
      code: "policy_conflict",
    })
    const store = await openTaskWorldExecutionStore(project.projectRoot, project.taskId)
    expect((await store.inspect()).policy).toBeNull()
    expect(await liveRecords(project)).toEqual(["31-live-execution-policy.json"])
    expect((await store.inspectV2()).policy?.content_digest).toBe(live.content_digest)
  })
})
