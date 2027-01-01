import { randomBytes } from "node:crypto"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CliErrorV2Schema } from "../../src/application/command-presentation.js"
import {
  checkTaskWorldExecutionClaimV2,
  claimTaskWorldExecutionGrantV2,
  readTaskWorldExecutionPolicyBasis,
} from "../../src/application/task-world/execution-policy.js"
import {
  prepareTaskWorldLiveExecutionPolicy,
  sealTaskWorldLiveExecutionGrant,
  type TaskWorldLiveAuthorizationInput,
  type TaskWorldLivePolicyInput,
  type TaskWorldLivePolicyResult,
  taskWorldLivePolicyProgramDigests,
  taskWorldLiveRosterRefusal,
} from "../../src/application/task-world/execution-policy-live.js"
import {
  taskWorldPiLiveRequestForPolicy,
  taskWorldPiLiveRequestMatchesPolicy,
} from "../../src/application/task-world/execution-request-live.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { runTaskCli } from "../../src/cli/task.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { TASK_WORLD_EXECUTION_MAX_GRANT_LIFETIME_MS } from "../../src/contracts/task-world-execution.js"
import {
  TASK_WORLD_LEGACY_LIVE,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  verifyTaskWorldExecutionGrantV2,
} from "../../src/contracts/task-world-execution-v2.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import { canonicalProjectRoot } from "../../src/project/private-filesystem.js"
import {
  taskWorldPiLiveProgramDigests,
  taskWorldPiLiveRequestGatewaySource,
  validateTaskWorldPiDockerRequestV6,
} from "../../src/runtime/docker-pi-live-contracts.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import {
  openTaskWorldHostAuthorizationStore,
  type TaskWorldHostAuthorizationObservation,
  type TaskWorldHostAuthorizationStore,
} from "../../src/runtime/task-world-host-authorization-store.js"
import type {
  TaskWorldLiveHostProbe,
  TaskWorldLiveHostProbeResult,
} from "../../src/runtime/task-world-live-host-probe.js"
import { TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES } from "../../src/runtime/task-world-pi-exchange-v2.js"
import { TASK_WORLD_PI_LIVE_LEGACY_PROFILE } from "../../src/runtime/task-world-pi-live-gateway.js"
import { openTaskWorldTaskStore } from "../../src/runtime/task-world-task-store.js"
import { createTaskWorldTaskFixture } from "../integration/task-world-task-fixture.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_ENDPOINT,
  EXAMPLE_MODEL,
} from "../support/provider-selection.js"
import { ownTemporaryRoot } from "../support/temporary-directory.js"
import {
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  GATEWAY_IMAGE,
  PI_IMAGE,
  PI_IMAGE_ID,
  preparePolicy,
  registerExecutionRoot,
  snapshotTask,
} from "./execution-run-fixture.js"

const EUID = process.geteuid?.() ?? 0
const DAEMON = { context_name: "desktop-linux", engine_id: "engine-a" }
const describePosix = process.platform === "win32" ? describe.skip : describe

beforeEach(ownTemporaryRoot)
afterEach(cleanupExecutionFixtures)
afterAll(disposeExecutionSnapshot)

type Project = Readonly<{ projectRoot: string; taskId: string; testId: string; root: string }>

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

const SUPPORTED = {
  kind: "supported",
  daemon: DAEMON,
  pi_image_id: PI_IMAGE_ID,
  duration_ms: 1_234,
  cleanup: "removed",
} satisfies TaskWorldLiveHostProbeResult

function fakeProbe(result: TaskWorldLiveHostProbeResult = SUPPORTED) {
  return vi.fn<TaskWorldLiveHostProbe>(async () => result)
}

function policyInput(
  project: Project,
  overrides: Partial<TaskWorldLivePolicyInput> = {},
): TaskWorldLivePolicyInput {
  return {
    schema: "goppi.task_world_execution_policy_input.v2",
    test_id: project.testId,
    pi_image_repo_digest: PI_IMAGE,
    gateway_image_repo_digest: GATEWAY_IMAGE,
    provider: "openai_compatible",
    endpoint: EXAMPLE_ENDPOINT,
    model: EXAMPLE_MODEL,
    credential_env: EXAMPLE_CREDENTIAL_ENV,
    allowed_new_paths: ["src/new.js"],
    max_gateway_requests: 4,
    max_gateway_request_bytes: 64 * 1024,
    max_output_tokens: 256,
    workload_timeout_ms: 60_000,
    max_reported_cost_usd: 0.25,
    ...overrides,
  }
}

function prepare(
  project: Project,
  dependencies: Parameters<typeof prepareTaskWorldLiveExecutionPolicy>[1],
  overrides: Partial<TaskWorldLivePolicyInput> = {},
): Promise<TaskWorldLivePolicyResult> {
  return prepareTaskWorldLiveExecutionPolicy(
    {
      project_root: project.projectRoot,
      task_id: project.taskId,
      docker_executable: "/nonexistent/docker",
      policy: policyInput(project, overrides),
    },
    dependencies,
  )
}

function authorization(
  overrides: Partial<TaskWorldLiveAuthorizationInput> = {},
): TaskWorldLiveAuthorizationInput {
  return {
    schema: "goppi.task_world_execution_authorization_input.v1",
    operator_label: "operator-declared",
    expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    max_gateway_requests: 4,
    max_reported_cost_usd: 0.2,
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
    ...overrides,
  }
}

async function readyProject(): Promise<Project> {
  return (await snapshotTask()).fixture
}

async function storeHistoricalPolicy(project: Project, home: string, version: "v2" | "v3") {
  const basis = await readTaskWorldExecutionPolicyBasis(
    project.projectRoot,
    project.taskId,
    project.testId,
  )
  if (basis.state !== "ready") throw new Error(`task not ready: ${basis.refusal}`)
  const host = hostStore(home)
  const observed = host.observeBinding(DAEMON)
  if (observed.state !== "observed") throw new Error("host binding unavailable")
  const attemptId = `pi-${randomBytes(16).toString("hex")}`
  const model = version === "v2" ? TASK_WORLD_LEGACY_LIVE.v2Model : TASK_WORLD_LEGACY_LIVE.v3Model
  const body = {
    schema: `goppi.task_world_execution_policy.${version}`,
    ...basis.fields,
    task_id: project.taskId,
    test_id: project.testId,
    attempt_id: attemptId,
    allowed_new_paths: ["src/new.js"],
    pi_image_repo_digest: PI_IMAGE,
    gateway_image_repo_digest: GATEWAY_IMAGE,
    pi_version_claim: "declared_1_8_0_unverified",
    image_identity: "declared_unverified",
    tool_policy: "pi_1_8_0_local_tools_v1",
    max_fresh_pi_attempts: 1,
    max_gateway_requests: 4,
    max_gateway_request_bytes: 64 * 1024,
    max_output_tokens: 256,
    workload_timeout_ms: 60_000,
    max_reported_cost_usd: 0.25,
    reported_cost_is_not_provider_billing_cap: true,
    independent_acceptance: "local_controls_unverified",
    merge_authority: "none",
    provider: TASK_WORLD_LEGACY_LIVE.provider,
    endpoint: TASK_WORLD_LEGACY_LIVE.endpoint,
    model,
    candidate_uid: 61_000,
    candidate_gid: 61_000,
    workspace_layout: "docker_tmpfs_volume_v1",
    workspace_limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
    network_profile: "internal_gateway_connect_relay_v1",
    egress_authority: TASK_WORLD_LEGACY_LIVE.egressAuthority,
    gateway_credential_name: TASK_WORLD_LEGACY_LIVE.credentialName,
    ...taskWorldPiLiveProgramDigests({
      profile: TASK_WORLD_PI_LIVE_LEGACY_PROFILE,
      taskId: project.taskId,
      attemptId,
      endpoint: TASK_WORLD_LEGACY_LIVE.endpoint,
      credentialEnvName: TASK_WORLD_LEGACY_LIVE.credentialName,
      model,
      maxRequests: 4,
      maxRequestBytes: 64 * 1024,
      maxOutputTokens: 256,
      requestTimeoutMs: 60_000,
      deadlineMs: 120_000,
    }),
    host_binding: observed.binding,
  }
  const sealed = await host.sealPolicyBinding(body as never)
  if (sealed.state !== "sealed") throw new Error("host binding could not be sealed")
  const record = { ...body, host_binding_mac: sealed.host_binding_mac }
  const policy = {
    ...record,
    content_digest: calculateLengthPrefixedSha256([
      `goppi:task-world-execution-policy:${version}`,
      canonicalJson(record),
    ]),
  }
  await writeImmutableProjectJson(
    await canonicalProjectRoot(project.projectRoot),
    `.goppi/task-world-tasks/${project.taskId}/31-live-execution-policy.json`,
    policy,
    { parent: "require_existing" },
  )
  return { policy, host }
}

async function recordedPolicy(project: Project, home: string) {
  const result = await prepare(project, { hostStore: hostStore(home), probe: fakeProbe() })
  if (result.state !== "recorded") throw new Error(`policy refused: ${result.refusal}`)
  return result.policy
}

async function storedLivePolicy(project: Project) {
  return (
    await (await openTaskWorldExecutionStore(project.projectRoot, project.taskId)).inspectV2()
  ).policy
}

/** Writes an owner-only JSON input file, as an operator would. */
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

describe("live workspace roster precheck", () => {
  const file = (path: string, size_bytes = 1) => ({
    path,
    mode: "100644" as const,
    blob_oid: "a".repeat(40),
    sha256: `sha256:${"b".repeat(64)}`,
    size_bytes,
  })

  it("counts directories as entries, so a roster the reader admits can exceed the cap", () => {
    // 2,500 files, each in its own directory: 5,000 entries, exactly the initial cap.
    const atCap = Array.from({ length: 2_500 }, (_, index) => file(`d${index}/f.js`))
    expect(taskWorldLiveRosterRefusal({ selected_files: atCap })).toBeNull()
    expect(taskWorldLiveRosterRefusal({ selected_files: [...atCap, file("d2500/f.js")] })).toBe(
      "initial_quota_exceeded",
    )
    expect(TASK_WORLD_LIVE_WORKSPACE_LIMITS.initial_entries).toBe(5_000)
  })

  it("counts whole 4 KiB pages up to 64 MiB", () => {
    const eight = Array.from({ length: 8 }, (_, index) => file(`big${index}.bin`, 8 * 1024 * 1024))
    expect(taskWorldLiveRosterRefusal({ selected_files: eight })).toBeNull()
    expect(taskWorldLiveRosterRefusal({ selected_files: [...eight, file("one.txt", 1)] })).toBe(
      "initial_quota_exceeded",
    )
  })

  it("refuses paths one host file system could alias", () => {
    expect(
      taskWorldLiveRosterRefusal({ selected_files: [file("src/A.js"), file("src/a.js")] }),
    ).toBe("path_collision")
  })
})

// The first test calibrates this file's task snapshot.
describePosix("live task policy and grant", { timeout: 120_000 }, () => {
  it.each(["v2", "v3"] as const)(
    "reads a stored %s policy but refuses every new execution step",
    async (version) => {
      const project = await readyProject()
      const home = await newDirectory("goppi-historical-policy-home-")
      const { policy, host } = await storeHistoricalPolicy(project, home, version)
      expect((await storedLivePolicy(project))?.content_digest).toBe(policy.content_digest)
      const stored = await storedLivePolicy(project)
      const intent = (
        await (await openTaskWorldTaskStore(project.projectRoot, project.taskId)).inspect()
      )?.intent
      if (stored === null || intent === undefined) throw new Error("historical task missing")
      const identity = { dev: "16777234", ino: "1234", uid: EUID, gid: 20, mode: 0o40700 }
      const request = taskWorldPiLiveRequestForPolicy({
        policy: stored,
        intent,
        claimDigest: `sha256:${"f".repeat(64)}`,
        workspaceRoot: "/private/historical-attempts",
        workspaceIdentity: identity,
        controlsIdentity: identity,
      })
      expect(validateTaskWorldPiDockerRequestV6(request).ok).toBe(true)
      expect(taskWorldPiLiveRequestMatchesPolicy(request, stored, intent)).toBe(true)
      expect(await readTaskWorldTask(project.projectRoot, project.taskId, true)).toMatchObject({
        execution_gate: "policy_prepared",
        policy_attempt: "model_retired",
        next_action: "create_new_task",
      })
      const probe = fakeProbe()
      expect(await prepare(project, { hostStore: host, probe })).toMatchObject({
        state: "refused",
        refusal: "policy_model_retired",
      })
      expect(probe).not.toHaveBeenCalled()
      expect(
        await sealTaskWorldLiveExecutionGrant(
          {
            project_root: project.projectRoot,
            task_id: project.taskId,
            grant_out: join(home, "grant.json"),
            authorization: authorization(),
          },
          { hostStore: host },
        ),
      ).toMatchObject({ state: "refused", refusal: "policy_model_retired" })
      expect(
        await checkTaskWorldExecutionClaimV2(
          {
            project_root: project.projectRoot,
            task_id: project.taskId,
            grant: {},
            daemon: DAEMON,
          },
          host,
        ),
      ).toMatchObject({ state: "refused", refusal: "policy_model_retired" })
    },
  )

  it("seals the live policy from the probed daemon, then answers the same policy again", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const probe = fakeProbe()

    const result = await prepare(project, { hostStore: hostStore(home), probe })
    expect(result.state).toBe("recorded")
    if (result.state !== "recorded") return
    const { policy } = result
    expect(result.publication).toBe("created")
    expect(result.host_capability).toEqual({
      state: "supported",
      duration_ms: 1_234,
      cleanup: "removed",
    })
    expect(probe).toHaveBeenCalledWith({
      executable: "/nonexistent/docker",
      image: GATEWAY_IMAGE,
      piImage: PI_IMAGE,
      signal: undefined,
    })
    expect(policy).toMatchObject({
      schema: "goppi.task_world_execution_policy.v4",
      task_id: project.taskId,
      model: "example-model-1",
      candidate_uid: 61_000,
      candidate_gid: 61_000,
      workspace_limits: TASK_WORLD_LIVE_WORKSPACE_LIMITS,
      allowed_new_paths: ["src/new.js"],
      host_binding: {
        operator_uid: EUID,
        host_identity: "host-a",
        docker_context_name: DAEMON.context_name,
        docker_engine_id: DAEMON.engine_id,
      },
      ...taskWorldLivePolicyProgramDigests(policy),
    })
    expect(await storedLivePolicy(project)).toEqual(policy)

    const again = await prepare(project, { hostStore: hostStore(home), probe: fakeProbe() })
    expect(again).toMatchObject({ state: "recorded", publication: "existing" })
    if (again.state === "recorded") expect(again.policy.content_digest).toBe(policy.content_digest)
  })

  it("refuses a policy file naming an invalid provider, endpoint, model or credential variable before probing the host", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    for (const [override, cause] of [
      [{ provider: "other-provider" }, "provider_unsupported"],
      [{ input_types: ["text", "image"] }, "input_types_unsupported"],
      [{ declared_model: { input_types: ["text", "image"] } }, "input_types_unsupported"],
      [{ endpoint: "http://api.example-provider.test/v1" }, "endpoint_invalid"],
      [{ endpoint: "https://127.0.0.1/v1" }, "endpoint_invalid"],
      [{ model: "bad model!" }, "model_invalid"],
      [{ credential_env: "PATH" }, "credential_env_invalid"],
    ] as const) {
      const probe = fakeProbe()
      expect(
        await prepare(project, { hostStore: hostStore(home), probe }, override as never),
        JSON.stringify(override),
      ).toEqual({
        state: "refused",
        refusal: "policy_input_invalid",
        cause,
        host_capability: { state: "not_checked", duration_ms: null, cleanup: "not_needed" },
      })
      expect(probe).not.toHaveBeenCalled()
    }
    expect(await storedLivePolicy(project)).toBeNull()
  })

  it("refuses beside a fixture policy without probing the host", async () => {
    const { fixture } = await snapshotTask()
    await preparePolicy(fixture)
    const probe = fakeProbe()
    const home = await newDirectory("goppi-live-policy-home-")
    expect(await prepare(fixture, { hostStore: hostStore(home), probe })).toMatchObject({
      state: "refused",
      refusal: "policy_conflict",
      host_capability: { state: "not_checked" },
    })
    expect(probe).not.toHaveBeenCalled()
  })

  it("refuses a task that is missing, not ready or has no matching acceptance", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const probe = fakeProbe()
    const dependencies = { hostStore: hostStore(home), probe }
    expect(
      await prepareTaskWorldLiveExecutionPolicy(
        {
          project_root: project.projectRoot,
          task_id: `task-${"0".repeat(32)}`,
          docker_executable: "docker",
          policy: policyInput(project),
        },
        dependencies,
      ),
    ).toMatchObject({ state: "refused", refusal: "task_not_found" })
    expect(
      await prepare(project, dependencies, { test_id: `test-${"0".repeat(32)}` }),
    ).toMatchObject({ state: "refused", refusal: "acceptance_not_ready" })
    expect(
      await prepare(project, dependencies, { allowed_new_paths: ["src/state.js"] }),
    ).toMatchObject({
      state: "refused",
      refusal: "policy_input_invalid",
      cause: "allowed_new_path_selected",
    })
    expect(
      await prepare(project, dependencies, { allowed_new_paths: ["src/new.js", "src/new.js"] }),
    ).toMatchObject({ refusal: "policy_input_invalid", cause: "allowed_new_path_duplicate" })

    const task = await (await openTaskWorldTaskStore(project.projectRoot, project.taskId)).inspect()
    if (task === null) throw new Error("task missing")
    await writeFile(join(task.intent.workspace_path, "src/state.js"), "changed\n")
    expect(await prepare(project, dependencies)).toMatchObject({
      state: "refused",
      refusal: "task_not_ready",
    })
    expect(probe).not.toHaveBeenCalled()
    expect(await storedLivePolicy(project)).toBeNull()
  })

  it("refuses an unsupported host after a cleaned-up probe and seals nothing", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const probe = fakeProbe({
      kind: "unsupported",
      cause: "engine_api_refused",
      code: "DOCKER_ENGINE_SOCKET_UNTRUSTED",
      duration_ms: 42,
      cleanup: "not_needed",
    })
    expect(await prepare(project, { hostStore: hostStore(home), probe })).toEqual({
      state: "refused",
      refusal: "host_unsupported",
      cause: "engine_api_refused",
      docker_code: "DOCKER_ENGINE_SOCKET_UNTRUSTED",
      host_capability: { state: "unsupported", duration_ms: 42, cleanup: "not_needed" },
    })
    expect(await storedLivePolicy(project)).toBeNull()
    // The host key is minted only when a policy is sealed.
    await expect(lstat(join(home, ".local"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses through the real probe when the Docker CLI cannot run", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    expect(await prepare(project, { hostStore: hostStore(home) })).toMatchObject({
      state: "refused",
      refusal: "host_unsupported",
      cause: "docker_unavailable",
      docker_code: "DOCKER_UNAVAILABLE",
      host_capability: { state: "unsupported", cleanup: "not_needed" },
    })
  })

  it("never seals as the candidate identity, on an unsupported platform or untrusted host state", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    expect(
      await prepare(project, {
        hostStore: hostStore(home, { account: () => ({ uid: 61_000, homedir: home }) }),
        probe: fakeProbe(),
      }),
    ).toMatchObject({ state: "refused", refusal: "candidate_identity_unsupported" })
    expect(
      await prepare(project, {
        hostStore: hostStore(home, { platform: "win32" }),
        probe: fakeProbe(),
      }),
    ).toMatchObject({
      state: "refused",
      refusal: "host_unsupported",
      cause: "platform_unsupported",
    })

    await mkdir(join(home, ".local/state"), { recursive: true, mode: 0o700 })
    await chmod(join(home, ".local/state"), 0o777)
    expect(
      await prepare(project, { hostStore: hostStore(home), probe: fakeProbe() }),
    ).toMatchObject({
      state: "refused",
      refusal: "authorization_state_unknown",
      cause: "host_state_unsafe",
      location: ".local/state",
    })
    expect(await storedLivePolicy(project)).toBeNull()
  })

  it("refuses an interrupted preparation before sealing", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const controller = new AbortController()
    controller.abort("SIGINT")
    expect(
      await prepare(project, {
        hostStore: hostStore(home),
        probe: fakeProbe(),
        signal: controller.signal,
      }),
    ).toMatchObject({ state: "refused", refusal: "interrupted" })
    expect(await storedLivePolicy(project)).toBeNull()
  })

  it("seals a grant into a new owner-only file that the live claim accepts once", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const out = await newDirectory("goppi-live-grant-out-")
    const policy = await recordedPolicy(project, home)
    const grantOut = join(out, "grant.json")

    const result = await sealTaskWorldLiveExecutionGrant(
      {
        project_root: project.projectRoot,
        task_id: project.taskId,
        grant_out: grantOut,
        authorization: authorization(),
      },
      { hostStore: hostStore(home) },
    )
    expect(result.state).toBe("recorded")
    if (result.state !== "recorded") return
    const file = await lstat(grantOut)
    expect({ mode: file.mode & 0o777, uid: file.uid, nlink: file.nlink }).toEqual({
      mode: 0o600,
      uid: EUID,
      nlink: 1,
    })
    const grant = verifyTaskWorldExecutionGrantV2(JSON.parse(await readFile(grantOut, "utf8")))
    expect(grant).toEqual(result.grant)
    expect(grant).toMatchObject({
      policy_digest: policy.content_digest,
      attempt_id: policy.attempt_id,
      authorized_by: "operator-declared",
      max_reported_cost_usd: 0.2,
      host_binding: policy.host_binding,
    })

    const claimed = await claimTaskWorldExecutionGrantV2(
      { project_root: project.projectRoot, task_id: project.taskId, grant, daemon: DAEMON },
      hostStore(home),
    )
    expect(claimed.state).toBe("claimed")

    // A later grant for the consumed attempt could never run.
    expect(
      await sealTaskWorldLiveExecutionGrant(
        {
          project_root: project.projectRoot,
          task_id: project.taskId,
          grant_out: join(out, "second.json"),
          authorization: authorization(),
        },
        { hostStore: hostStore(home) },
      ),
    ).toEqual({ state: "refused", refusal: "grant_conflict" })
  })

  it("refuses a grant for a bad declaration, path, host or missing policy without writing, and seals one inside each expiry bound", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const out = await newDirectory("goppi-live-grant-out-")
    // Every seal reads this one instant, so the expiry checks are exact at their boundaries.
    const now = Date.now()
    const grant = (
      overrides: Partial<TaskWorldLiveAuthorizationInput>,
      grantOut = join(out, "grant.json"),
      store = hostStore(home),
    ) =>
      sealTaskWorldLiveExecutionGrant(
        {
          project_root: project.projectRoot,
          task_id: project.taskId,
          grant_out: grantOut,
          authorization: authorization(overrides),
        },
        { hostStore: store, nowMs: now },
      )
    expect(await grant({})).toEqual({ state: "refused", refusal: "policy_missing" })
    await recordedPolicy(project, home)

    for (const [overrides, cause] of [
      [{ max_gateway_requests: 3 }, "max_gateway_requests_not_policy"],
      [{ max_reported_cost_usd: 0.5 }, "max_reported_cost_above_policy"],
      [{ expires_at: new Date(now).toISOString() }, "expired"],
      [
        {
          expires_at: new Date(now + TASK_WORLD_EXECUTION_MAX_GRANT_LIFETIME_MS + 1).toISOString(),
        },
        "lifetime_over_24_hours",
      ],
    ] as const)
      expect(await grant(overrides)).toEqual({
        state: "refused",
        refusal: "authorization_input_invalid",
        cause,
      })
    expect(await grant({}, "relative/grant.json")).toEqual({
      state: "refused",
      refusal: "grant_out_invalid",
      cause: "path_not_absolute",
    })
    expect(await grant({}, join(out, "missing-directory", "grant.json"))).toEqual({
      state: "refused",
      refusal: "grant_out_invalid",
      cause: "parent_missing",
    })
    expect(await grant({}, undefined, hostStore(home, { hostIdentity: "host-b" }))).toEqual({
      state: "refused",
      refusal: "host_binding_mismatch",
    })
    // This account under a host key that never sealed the policy: refused before any key exists.
    const keyless = await newDirectory("goppi-live-policy-home-")
    expect(await grant({}, undefined, hostStore(keyless))).toEqual({
      state: "refused",
      refusal: "host_binding_mismatch",
    })
    expect(await readdir(keyless)).toEqual([])
    await expect(lstat(join(out, "grant.json"))).rejects.toMatchObject({ code: "ENOENT" })

    await writeFile(join(out, "grant.json"), "operator file\n", { mode: 0o600 })
    expect(await grant({})).toEqual({
      state: "refused",
      refusal: "grant_out_exists",
      cause: "file_exists",
    })
    expect(await readFile(join(out, "grant.json"), "utf8")).toBe("operator file\n")

    // Just inside each bound the grant is sealed: a millisecond before it expires, and the whole
    // lifetime.
    for (const [expiresMs, name] of [
      [now + 1, "inside-expiry.json"],
      [now + TASK_WORLD_EXECUTION_MAX_GRANT_LIFETIME_MS, "inside-lifetime.json"],
    ] as const)
      expect(
        await grant({ expires_at: new Date(expiresMs).toISOString() }, join(out, name)),
      ).toMatchObject({ state: "recorded" })
  })

  it("runs both commands through the task CLI with agreeing JSON and human output", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const inputs = await newDirectory("goppi-live-cli-inputs-")
    const live = { hostStore: hostStore(home), probe: fakeProbe() }
    const policyFile = await privateJson(inputs, policyInput(project))
    const base = ["--project", project.projectRoot, "--task", project.taskId]

    const recorded = await cli(["policy", ...base, "--policy-file", policyFile], live)
    expect(recorded).toMatchObject({ code: 0, stderr: "" })
    const output = JSON.parse(recorded.stdout)
    expect(output).toMatchObject({
      state: "recorded",
      publication: "created",
      task_id: project.taskId,
      model: "example-model-1",
      host_capability: { state: "supported", duration_ms: 1_234 },
      next_action: "seal_grant",
    })
    const human = await cli(["policy", ...base, "--policy-file", policyFile, "--human"], live)
    expect(human.code).toBe(0)
    expect(human.stdout).toContain(`Policy digest: ${output.policy_digest}`)
    expect(human.stdout).toContain(`Attempt: ${output.attempt_id}`)
    expect(human.stdout).toContain("goppi task grant")

    const authorizationFile = await privateJson(inputs, authorization())
    const grantOut = join(inputs, "grant.json")
    const granted = await cli(
      ["grant", ...base, "--authorization-file", authorizationFile, "--grant-out", grantOut],
      live,
    )
    expect(granted).toMatchObject({ code: 0, stderr: "" })
    const grantOutput = JSON.parse(granted.stdout)
    expect(grantOutput).toMatchObject({
      state: "recorded",
      grant_path: grantOut,
      policy_digest: output.policy_digest,
      provenance: "operator_declared_unverified",
      next_action: "inspect_policy_and_grant",
    })
    expect(grantOutput).not.toHaveProperty("task_run")
    expect(grantOutput.grant_digest).toBe(
      verifyTaskWorldExecutionGrantV2(JSON.parse(await readFile(grantOut, "utf8"))).content_digest,
    )
    // The grant's MAC never reaches the terminal; it stays in the file.
    expect(granted.stdout).not.toContain("host_binding_mac")

    const grantHuman = await cli(
      [
        "grant",
        ...base,
        "--authorization-file",
        authorizationFile,
        "--grant-out",
        join(inputs, "grant-2.json"),
        "--human",
      ],
      live,
    )
    expect(grantHuman.code).toBe(0)
    expect(grantHuman.stdout).toContain("not independent approval")
    expect(grantHuman.stdout).toContain(
      `then run goppi task run --project <evidence-directory> --task ${project.taskId} --workspace-root`,
    )
    const again = await cli(
      ["grant", ...base, "--authorization-file", authorizationFile, "--grant-out", grantOut],
      live,
    )
    expect(again.code).toBe(3)
    expect(CliErrorV2Schema.parse(JSON.parse(again.stderr))).toEqual({
      schema: "goppi.cli_error.v2",
      error: {
        code: "grant_out_exists",
        task_id: project.taskId,
        cause: "file_exists",
        next_action: "choose_new_grant_path",
        remediation: "Choose a new grant output path. Goppi does not replace an existing file.",
      },
    })
  })

  it("keeps the declared reported cost apart from the limits the attempt enforces", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const inputs = await newDirectory("goppi-live-cli-inputs-")
    const live = { hostStore: hostStore(home), probe: fakeProbe() }
    const policyFile = await privateJson(inputs, policyInput(project))
    const authorizationFile = await privateJson(inputs, authorization())
    const base = ["--project", project.projectRoot, "--task", project.taskId]
    const grantArgs = (name: string) => [
      "grant",
      ...base,
      "--authorization-file",
      authorizationFile,
      "--grant-out",
      join(inputs, name),
    ]
    const declared = (max: number) => ({
      max_reported_cost_usd: max,
      measurement: "not_measured",
      reported_cost_is_not_provider_billing_cap: true,
    })
    const sentence = (max: number) =>
      `Declared reported cost: ${max} USD. It is a declaration, not a limit: the live attempt does not measure reported cost or stop on it, and reported cost is not a provider billing cap.`
    const limitsLine = (stdout: string) =>
      stdout.split("\n").find((line) => line.startsWith("Limits:"))

    const policy = JSON.parse(
      (await cli(["policy", ...base, "--policy-file", policyFile], live)).stdout,
    )
    expect(policy.limits).toEqual({
      max_gateway_requests: 4,
      max_gateway_request_bytes: 64 * 1024,
      max_output_tokens: 256,
      workload_timeout_ms: 60_000,
      exchange_budget_bytes: TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
      workspace: TASK_WORLD_LIVE_WORKSPACE_LIMITS,
    })
    expect(policy.declared_reported_cost).toEqual(declared(0.25))
    expect(policy.policy).not.toHaveProperty("exchange_budget_bytes")
    // These limits are what the attempt's own request carries to the gateway and Docker, and that
    // request holds no cost at all.
    const intent = (
      await (await openTaskWorldTaskStore(project.projectRoot, project.taskId)).inspect()
    )?.intent
    if (intent === undefined) throw new Error("task intent missing")
    const identity = { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16832 }
    const request = taskWorldPiLiveRequestForPolicy({
      policy: policy.policy,
      intent,
      claimDigest: `sha256:${"c".repeat(64)}`,
      workspaceRoot: inputs,
      workspaceIdentity: identity,
      controlsIdentity: identity,
    })
    expect(taskWorldPiLiveRequestGatewaySource(request)).toContain(
      "const maxExchangeBytes = " + policy.limits.exchange_budget_bytes,
    )
    // Every reported limit needs a counterpart the attempt enforces; a new one fails here until it
    // has one. The workspace limits are the sealed constants its tmpfs volume is made with.
    const enforced: Record<string, unknown> = {
      max_gateway_requests: request.gateway.max_requests,
      max_gateway_request_bytes: request.gateway.max_request_bytes,
      max_output_tokens: request.gateway.max_output_tokens,
      workload_timeout_ms: request.limits.workload_timeout_ms,
      exchange_budget_bytes: TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
      workspace: TASK_WORLD_LIVE_WORKSPACE_LIMITS,
    }
    for (const [key, value] of Object.entries(policy.limits)) expect(enforced[key]).toEqual(value)
    const keys = (value: unknown): string[] =>
      value !== null && typeof value === "object"
        ? Object.entries(value).flatMap(([key, child]) => [key, ...keys(child)])
        : []
    expect(keys(request).filter((key) => /cost/iu.test(key))).toEqual([])
    const policyHuman = (
      await cli(["policy", ...base, "--policy-file", policyFile, "--human"], live)
    ).stdout
    expect(limitsLine(policyHuman)).toBe(
      "Limits: 4 gateway requests of at most 65536 bytes, each asking for at most 256 output tokens, and a 60000 ms workload; every request and response together stay within this build's fixed exchange budget of " +
        policy.limits.exchange_budget_bytes +
        " bytes.",
    )
    expect(policyHuman).toContain(sentence(0.25))

    const grant = JSON.parse((await cli(grantArgs("grant.json"), live)).stdout)
    expect(grant).not.toHaveProperty("max_reported_cost_usd")
    expect(grant).toMatchObject({ max_gateway_requests: 4, declared_reported_cost: declared(0.2) })
    const grantHuman = (await cli([...grantArgs("grant-2.json"), "--human"], live)).stdout
    expect(grantHuman).toContain(
      `Bound policy: ${policy.policy_digest}, attempt ${policy.attempt_id}, 4 gateway requests.\n${sentence(0.2)}`,
    )

    // Every view of the live attempt says the same thing about cost as task run does.
    for (const command of ["show", "check", "result"]) {
      const view = (await cli([command, ...base, "--human"], live)).stdout
      if (command === "check") {
        expect(view).toContain("CHECK: readiness blocked")
        const recordPath = view.match(/^Record: (.+)$/mu)?.[1] ?? ""
        const record = JSON.parse(await readFile(recordPath, "utf8"))
        expect(JSON.parse(record.stdout)).toMatchObject({
          readiness: "blocked",
        })
        expect(record.full_text).toContain(
          "An HTTP response alone is no model success, and this attempt measures no cost.",
        )
        expect(record.full_text).not.toContain("reported cost")
      } else {
        expect(view).toContain(
          "An HTTP response alone is no model success, and this attempt measures no cost.",
        )
      }
      expect(view).not.toContain("reported cost")
    }
    // The machine-read result names the policy's declaration, never the grant's own: its JSON and
    // MCP goppi_get_task's subject, both read through this test's host records.
    const result = JSON.parse((await cli(["result", ...base], live)).stdout)
    expect(result.attempt.declared_reported_cost).toEqual(declared(0.25))
    const envelope = JSON.parse((await cli(["result", ...base, "--json-envelope"], live)).stdout)
    expect(envelope.subject).toEqual(result)
    expect(envelope.subject.attempt.declared_reported_cost).toEqual(declared(0.25))
  })

  it("refuses unsafe input files, unknown options and argv secrets through the CLI", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const inputs = await newDirectory("goppi-live-cli-inputs-")
    const probe = fakeProbe()
    const live = { hostStore: hostStore(home), probe }
    const base = ["--project", project.projectRoot, "--task", project.taskId]

    const readable = await privateJson(inputs, policyInput(project), 0o644)
    const symlinked = join(inputs, "link.json")
    await symlink(await privateJson(inputs, policyInput(project)), symlinked)
    const wrongSchema = await privateJson(inputs, { ...policyInput(project), max_output_tokens: 0 })
    const invalidModel = await privateJson(inputs, { ...policyInput(project), model: "bad model!" })
    const invalidEndpoint = await privateJson(inputs, {
      ...policyInput(project),
      endpoint: "http://api.example-provider.test/v1",
    })
    const invalidCredEnv = await privateJson(inputs, {
      ...policyInput(project),
      credential_env: "PATH",
    })
    const hardlinked = await privateJson(inputs, policyInput(project))
    await link(hardlinked, join(inputs, "second-name.json"))
    const empty = join(inputs, "empty.json")
    await writeFile(empty, "", { mode: 0o600 })
    const notUtf8 = join(inputs, "latin1.json")
    await writeFile(notUtf8, Buffer.from([0x22, 0xff, 0x22]), { mode: 0o600 })
    const notJson = join(inputs, "not.json")
    await writeFile(notJson, "{", { mode: 0o600 })
    for (const [file, cause] of [
      [readable, "mode_not_private"],
      [symlinked, "link"],
      [join(inputs, "absent.json"), "missing"],
      ["relative.json", "path_not_absolute"],
      [hardlinked, "hardlinked"],
      [empty, "empty"],
      [notUtf8, "not_utf8"],
      [notJson, "json_invalid"],
      [wrongSchema, "schema_invalid"],
      [invalidModel, "model_invalid"],
      [invalidEndpoint, "endpoint_invalid"],
      [invalidCredEnv, "credential_env_invalid"],
    ] as const) {
      const refused = await cli(["policy", ...base, "--policy-file", file], live)
      expect(refused.code).toBe(3)
      expect(JSON.parse(refused.stderr)).toMatchObject({
        error: { code: "policy_input_invalid", cause, next_action: "fix_policy_file" },
      })
      const human = await cli(["policy", ...base, "--policy-file", file, "--human"], live)
      expect(human.stderr).toContain("mode 0600")
    }
    expect(probe).not.toHaveBeenCalled()

    for (const argv of [
      ["policy", ...base],
      ["policy", ...base, "--policy-file", readable, "--api-key", "sk-test"],
      ["grant", ...base, "--authorization-file", readable],
      ["grant", ...base, "--authorization-file", readable, "--grant-out", "x", "--grant", "{}"],
      ["grant", ...base, "--authorization-file", readable, "--grant-out", "x", "--docker", "d"],
    ])
      expect(await cli(argv, live)).toEqual({
        code: 3,
        stdout: "",
        stderr: `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_usage_invalid", remediation: "Run goppi task --help and provide the required task or project options." } })}\n`,
      })

    const usage = await cli(["--help"], live)
    expect(usage.stdout).toContain("goppi task policy --project")
    expect(usage.stdout).toContain("goppi.task_world_execution_authorization_input.v1")
    expect(usage.stdout).toContain("goppi task run --project <evidence-directory> --task <id>")
    expect(usage.stdout).not.toContain("not included yet")
  })
  it("names why a grant path cannot hold the grant, with a fix the operator can run", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const out = await newDirectory("goppi-live-grant-out-")
    await recordedPolicy(project, home)
    const grant = (grantOut: string) =>
      sealTaskWorldLiveExecutionGrant(
        {
          project_root: project.projectRoot,
          task_id: project.taskId,
          grant_out: grantOut,
          authorization: authorization(),
        },
        { hostStore: hostStore(home) },
      )
    const open = join(out, "open")
    await mkdir(open, { mode: 0o755 })
    await chmod(open, 0o755)
    const real = join(out, "real")
    await mkdir(real, { mode: 0o700 })
    await symlink(real, join(out, "alias"))
    await symlink(join(out, "elsewhere.json"), join(real, "link.json"))
    await mkdir(join(real, "directory.json"), { mode: 0o700 })
    const taskRecords = join(project.projectRoot, ".goppi/task-world-tasks", project.taskId)
    const tmp = (await realpath("/tmp")) === "/tmp" ? "directory_not_private" : "path_not_canonical"
    for (const [path, refusal, cause] of [
      [join(open, "grant.json"), "grant_out_invalid", "directory_not_private"],
      [join(out, "alias", "grant.json"), "grant_out_invalid", "path_not_canonical"],
      [`/tmp/goppi-live-grant-${randomBytes(4).toString("hex")}.json`, "grant_out_invalid", tmp],
      [
        join(taskRecords, "36-live-execution-grant.json"),
        "grant_out_invalid",
        "path_overlaps_task_evidence",
      ],
      [join(real, "link.json"), "grant_out_invalid", "target_is_link"],
      [join(real, "directory.json"), "grant_out_invalid", "target_is_directory"],
    ] as const)
      expect({ path, result: await grant(path) }).toEqual({
        path,
        result: { state: "refused", refusal, cause },
      })
    await expect(lstat(join(taskRecords, "36-live-execution-grant.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    const inputs = await newDirectory("goppi-live-cli-inputs-")
    const authorizationFile = await privateJson(inputs, authorization())
    const refused = await cli(
      [
        "grant",
        "--project",
        project.projectRoot,
        "--task",
        project.taskId,
        "--authorization-file",
        authorizationFile,
        "--grant-out",
        join(open, "grant.json"),
      ],
      { hostStore: hostStore(home) },
    )
    expect(refused.code).toBe(3)
    expect(JSON.parse(refused.stderr).error).toMatchObject({
      code: "grant_out_invalid",
      cause: "directory_not_private",
      next_action: "prepare_grant_directory",
    })
    const human = await cli(
      [
        "grant",
        "--project",
        project.projectRoot,
        "--task",
        project.taskId,
        "--authorization-file",
        authorizationFile,
        "--grant-out",
        join(out, "alias", "grant.json"),
        "--human",
      ],
      { hostStore: hostStore(home) },
    )
    expect(human.stderr).toContain("pwd -P")
    const parentHuman = await cli(
      [
        "grant",
        "--project",
        project.projectRoot,
        "--task",
        project.taskId,
        "--authorization-file",
        authorizationFile,
        "--grant-out",
        join(out, "absent", "grant.json"),
        "--human",
      ],
      { hostStore: hostStore(home) },
    )
    expect(parentHuman.stderr).toContain("mkdir -m 700 ~/goppi-authorizations")
  })

  it("prepares again only on the policy's own account, host, daemon and host key", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    const policy = await recordedPolicy(project, home)
    const otherHome = await newDirectory("goppi-live-policy-home-")
    for (const dependencies of [
      {
        hostStore: hostStore(home),
        probe: fakeProbe({ ...SUPPORTED, daemon: { ...DAEMON, engine_id: "engine-b" } }),
      },
      { hostStore: hostStore(home, { hostIdentity: "host-b" }), probe: fakeProbe() },
      { hostStore: hostStore(otherHome), probe: fakeProbe() },
    ])
      expect(await prepare(project, dependencies)).toMatchObject({
        state: "refused",
        refusal: "host_binding_mismatch",
      })
    const report = await cli(
      [
        "policy",
        "--project",
        project.projectRoot,
        "--task",
        project.taskId,
        "--policy-file",
        await privateJson(await newDirectory("goppi-live-cli-inputs-"), policyInput(project)),
      ],
      { hostStore: hostStore(otherHome), probe: fakeProbe() },
    )
    expect(JSON.parse(report.stderr).error).toMatchObject({
      code: "host_binding_mismatch",
      next_action: "prepare_on_policy_host",
    })
    expect(await storedLivePolicy(project)).toEqual(policy)

    // Once claimed, preparing again answers the consumed attempt rather than a new grant.
    const out = await newDirectory("goppi-live-grant-out-")
    const sealed = await sealTaskWorldLiveExecutionGrant(
      {
        project_root: project.projectRoot,
        task_id: project.taskId,
        grant_out: join(out, "grant.json"),
        authorization: authorization(),
      },
      { hostStore: hostStore(home) },
    )
    if (sealed.state !== "recorded") throw new Error("grant refused")
    expect(
      (
        await claimTaskWorldExecutionGrantV2(
          {
            project_root: project.projectRoot,
            task_id: project.taskId,
            grant: sealed.grant,
            daemon: DAEMON,
          },
          hostStore(home),
        )
      ).state,
    ).toBe("claimed")
    const again = await prepare(project, { hostStore: hostStore(home), probe: fakeProbe() })
    expect(again).toMatchObject({ state: "recorded", publication: "existing", attempt: "claimed" })
  })

  it("reports an interrupted capability check as interrupted, not unsupported", async () => {
    const project = await readyProject()
    const home = await newDirectory("goppi-live-policy-home-")
    expect(
      await prepare(project, {
        hostStore: hostStore(home),
        probe: fakeProbe({
          kind: "unsupported",
          cause: "interrupted",
          duration_ms: 7,
          cleanup: "removed",
        }),
      }),
    ).toEqual({
      state: "refused",
      refusal: "interrupted",
      host_capability: { state: "interrupted", duration_ms: 7, cleanup: "removed" },
    })
  })

  it("refuses a directory-heavy task through the entry point before probing the host", async () => {
    // 100 files, each under its own `deep/dNN/` and 49 more directories: `src`, `deep` and 100
    // chains of 50 make 5,002 directories, which with 101 files exceed the 5,000 initial entries
    // although the workspace reader (it counts files) admits them. Deeper chains would need fewer
    // files but make each later scan of the workspace slower.
    const chain = Array.from({ length: 49 }, () => "a").join("/")
    const files = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        `deep/d${String(index).padStart(2, "0")}/${chain}/f.txt`,
        "x\n",
      ]),
    )
    // The roster refuses before readiness, so the created task needs no review or acceptance test.
    const fixture = await createTaskWorldTaskFixture({
      rootPrefix: join(HOST_TEMPORARY_ROOT, "goppi-live-roster-"),
      register: registerExecutionRoot,
      extra: { files, include: ["deep/"] },
      stage: "created",
    })
    const home = await newDirectory("goppi-live-policy-home-")
    const probe = fakeProbe()
    const inputs = await newDirectory("goppi-live-cli-inputs-")
    const refused = await cli(
      [
        "policy",
        "--project",
        fixture.projectRoot,
        "--task",
        fixture.taskId,
        "--policy-file",
        await privateJson(inputs, policyInput(fixture)),
      ],
      { hostStore: hostStore(home), probe },
    )
    expect(refused.code).toBe(3)
    expect(JSON.parse(refused.stderr).error).toMatchObject({
      code: "workspace_roster_refused",
      cause: "initial_quota_exceeded",
      next_action: "reduce_task_files",
      host_capability: { state: "not_checked" },
    })
    expect(probe).not.toHaveBeenCalled()
    expect(await storedLivePolicy(fixture)).toBeNull()
  })
})
