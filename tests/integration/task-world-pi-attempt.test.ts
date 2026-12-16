import { type ChildProcess, execFile, fork } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"
import { chmod, chown, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, describe, expect, it, vi } from "vitest"

import { TASK_WORLD_PI_GATEWAY_PROVIDER_ID } from "../../src/contracts/pi-provider.js"

import type {
  TaskWorldPiDockerRequestV5,
  TaskWorldWorkspaceIdentity,
} from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { hasDockerAttemptState, openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import type { TaskWorldPiFixtureStep } from "../../src/runtime/task-world-pi-gateway-source.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { taskWorldPiRequest } from "../runtime/task-world-pi-request-fixture.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { syntheticPiModel } from "../support/provider-selection.js"
import { recordStartHolds } from "./docker-start-holds.js"
import { testDockerUserNamespace } from "./docker-user-namespace.js"
import { TASK_WORLD_NODE_IMAGE } from "./task-world-task-fixture.js"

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

const execFileAsync = promisify(execFile)
const dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"
const describeDocker = process.env["GOPPI_DOCKER_TESTS"] === "1" ? describe : describe.skip
const roots = new Set<string>()
const attempts = new Set<string>()
const workers = new Set<ChildProcess>()
// Each run stands in for a caller whose stored policy and claim still match the request; the
// fixture profile's gateway holds no credential, so it is handed none.
const confirm = { confirmBinding: () => true, gatewayEnvironment: {} }
const writeFixture: readonly TaskWorldPiFixtureStep[] = [
  {
    kind: "tool_call",
    tool: "write",
    arguments: { path: "src/state.js", content: "export const state = 'fixed'\n" },
  },
  { kind: "final", text: "done" },
]
const sleepFixture: readonly TaskWorldPiFixtureStep[] = [
  { kind: "tool_call", tool: "bash", arguments: { command: "sleep 60" } },
  { kind: "final", text: "done" },
]

afterEach(async () => {
  profile.gatewayCredentials = null
  for (const worker of workers) if (worker.exitCode === null) worker.kill("SIGKILL")
  workers.clear()
  for (const attemptId of attempts) {
    const containers = await docker([
      "ps",
      "-aq",
      "--filter",
      `label=dev.goppi.attempt=${attemptId}`,
    ])
    if (containers !== "") await docker(["rm", "-f", ...containers.split("\n")]).catch(() => "")
    const volumes = await docker([
      "volume",
      "ls",
      "-q",
      "--filter",
      `label=dev.goppi.attempt=${attemptId}`,
    ])
    if (volumes !== "") await docker(["volume", "rm", ...volumes.split("\n")]).catch(() => "")
  }
  attempts.clear()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describeDocker("task-world Pi socket attempt owner (real daemon, fixture provider)", () => {
  recordStartHolds()
  it("runs one fixture Pi attempt to completion and never starts a second pod for it", async () => {
    const fixture = await createPiFixture({ fixture: writeFixture })
    const first = createLocalDockerExecutor(fixture.executorInput)
    const second = createLocalDockerExecutor(fixture.executorInput)
    const results = await Promise.all([
      first.executeTaskWorldPi(fixture.request, confirm),
      second.executeTaskWorldPi(fixture.request, confirm),
    ])
    const observed = results.find((result) => result.kind === "observed")
    expect(
      observed,
      JSON.stringify(
        results.map((result) => (result.kind === "observed" ? result.receipt : result)),
      ),
    ).toBeDefined()
    expect(results.filter((result) => result.kind === "observed")).toHaveLength(1)
    expect(results.find((result) => result.kind !== "observed")).toMatchObject({
      kind: "unavailable",
      code: "ATTEMPT_IN_PROGRESS",
    })
    if (observed?.kind !== "observed" || observed.output_state !== "available") return
    expect(observed.receipt).toMatchObject({ termination_reason: "completed", exit_code: 0 })
    expect(observed.cleanup).toBe("removed")
    const events = (observed.output.stdout.exactText() ?? "")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(
      events
        .filter((event) => event["type"] === "tool_execution_end")
        .map((event) => event["isError"]),
    ).toEqual([false])
    expect(await readFile(join(fixture.workspace, "src/state.js"), "utf8")).toBe(
      "export const state = 'fixed'\n",
    )

    const reader = await openDockerAttemptReader(fixture.projectRoot)
    const journal = await reader.inspect(fixture.attemptId)
    expect(journal?.reservation.schema).toBe("goppi.docker_attempt_reservation.v5")
    expect(journal?.startIntended).toBe(true)
    expect(journal?.cleanup).toBe("removed")
    expect(journal?.pod).toMatchObject({
      volume: { volume_name: expect.stringMatching(/-sock$/u) },
      gatewayCheck: { user: "0:0", network: "none", cap_add: "CHOWN", volume_rw: true },
      gatewayStartIntent: { schema: "goppi.task_world_pi_gateway_start_intended.v1" },
      precreateCheck: { status: "matches_request", binding_check: "caller_confirmed" },
      gatewayTerminal: { state: "killed", ownership: "exact" },
      ledger: {
        status: "collected",
        reason: null,
        summary: {
          admitted: 2,
          forwarded: 2,
          upstream_completed: 2,
          unresolved: 0,
          rejected_after_deadline: 0,
          deadline_reached: false,
        },
      },
      gatewayCleanup: { ownership: "exact" },
      volumeRemoval: { state: "removed" },
      candidateCleaned: true,
    })
    expect(journal?.mountCheck).toMatchObject({
      schema: "goppi.task_world_pi_mount_checked.v1",
      workspace_rw: true,
      controls_rw: false,
      volume_rw: false,
      network: "none",
    })
    // The sealed ledger is the collected bytes of this attempt's gateway, not a summary only.
    const ledgerText = journal?.pod?.ledger?.text ?? ""
    expect(journal?.pod?.ledger?.sha256).toBe(sha256(ledgerText))
    expect(
      ledgerText
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { attempt_id: string; state: string })
        .map((event) => [event.attempt_id === fixture.attemptId, event.state]),
    ).toEqual(
      [1, 2].flatMap(() => [
        [true, "admitted"],
        [true, "forwarded"],
        [true, "upstream_completed"],
      ]),
    )
    expect(journal?.pod?.gatewayCleanup?.container_id).toBe(journal?.pod?.gateway?.container_id)
    expect(journal?.pod?.gateway?.container_id).toMatch(/^[a-f0-9]{64}$/u)
    expect(await reader.readTaskWorldPiObservation(fixture.attemptId)).toMatchObject({
      termination_reason: "completed",
      binding_check: "caller_confirmed",
      workspace_identity: "unchanged",
      delta_status: "unattributed_workspace_delta",
      changes: [{ path: "src/state.js", operation: "modify" }],
      scope: "within_allowed_paths",
      provider_contact: {
        external_provider: "none",
        ledger_status: "collected",
        prepared_responses: 2,
        pi_receipt: "not_observed",
      },
      attribution: "unattributed",
      model_execution: "not_performed_fixture_provider",
    })
    // The candidate's two streams are sealed in 25 as the bytes the receipt vouches for.
    const sealed = await reader.readTaskWorldPiCandidateOutput(fixture.attemptId)
    expect(sealed).toMatchObject({ kind: "recorded", arrivals: "complete" })
    if (sealed?.kind !== "recorded") return
    if (observed.output_state !== "available") throw new Error("fixture output was withheld")
    for (const stream of ["stdout", "stderr"] as const)
      expect(
        Buffer.from(sealed.output[stream].bytes()).equals(
          Buffer.from(observed.output[stream].bytes()),
        ),
      ).toBe(true)
    expect(sealed.stdout_arrivals.at(-1)?.[0]).toBe(observed.output.stdout.byteLength)
    await expectNoPodResources(fixture.attemptId)
    expect(await fixture.starts()).toEqual({ candidate: 1, gateway: 1 })

    const replay = await createLocalDockerExecutor({
      ...fixture.executorInput,
      dockerExecutable: "/missing-goppi-docker",
    }).executeTaskWorldPi(fixture.request, confirm)
    expect(replay).toEqual({
      kind: "recorded",
      receipt: observed.receipt,
      output_available: false,
      cleanup: "removed",
    })
    expect(await first.recoverTaskWorldPi(fixture.attemptId)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    expect(await first.recover(fixture.attemptId)).toEqual({
      kind: "unavailable",
      code: "INVALID_REQUEST",
      retryable: false,
    })
    expect(await first.recoverTaskWorld(fixture.attemptId)).toMatchObject({
      code: "INVALID_REQUEST",
    })
    expect(await first.recoverTaskWorldCalibration(fixture.attemptId)).toMatchObject({
      code: "INVALID_REQUEST",
    })
    expect(await fixture.starts()).toEqual({ candidate: 1, gateway: 1 })
  }, 120_000)

  it.each([
    {
      label: "contents before candidate creation",
      hook: "precreate-content",
      check: "workspace_changed",
    },
    { label: "inode after candidate creation", hook: "postcreate-inode", check: "matches_request" },
  ] as const)(
    "does not start the candidate when the workspace $label changes",
    async ({ hook, check }) => {
      const fixture = await createPiFixture({ fixture: writeFixture, hook })
      const result = await createLocalDockerExecutor(fixture.executorInput).executeTaskWorldPi(
        fixture.request,
        confirm,
      )
      expect(result).toEqual({
        kind: "unavailable",
        code: "WORKSPACE_SOURCE_INVALID",
        retryable: false,
      })
      const journal = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
        fixture.attemptId,
      )
      expect(journal?.startIntended).toBe(false)
      // A post-creation source refusal keeps the passed mount check; a precreate one has none.
      expect(journal?.mountCheck === null).toBe(hook === "precreate-content")
      expect(journal?.receipt?.termination_reason).toBe("interrupted_before_start")
      expect(journal?.receipt?.container_id).toBe(
        hook === "postcreate-inode" ? journal?.container?.container_id : null,
      )
      expect(journal?.pod?.precreateCheck?.status).toBe(check)
      expect(journal?.pod?.gatewayTerminal?.state).toBe("killed")
      expect(journal?.pod?.ledger).toMatchObject({ status: "collected", summary: { admitted: 0 } })
      expect(journal?.cleanup).toBe("removed")
      await expectNoPodResources(fixture.attemptId)
      expect(await fixture.starts()).toEqual({ candidate: 0, gateway: 1 })
      expect(
        await createLocalDockerExecutor(fixture.executorInput).executeTaskWorldPi(
          fixture.request,
          confirm,
        ),
      ).toMatchObject({
        kind: "recorded",
        receipt: { termination_reason: "interrupted_before_start" },
      })
    },
    60_000,
  )

  it("does not start the candidate when the caller's policy binding no longer matches", async () => {
    const fixture = await createPiFixture({ fixture: writeFixture })
    const result = await createLocalDockerExecutor(fixture.executorInput).executeTaskWorldPi(
      fixture.request,
      { confirmBinding: () => false, gatewayEnvironment: {} },
    )
    expect(result).toEqual({
      kind: "unavailable",
      code: "INPUT_BINDING_MISMATCH",
      retryable: false,
    })
    const journal = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.attemptId,
    )
    expect(journal?.pod?.precreateCheck).toMatchObject({
      status: "binding_unconfirmed",
      binding_check: "caller_rejected",
    })
    expect(journal?.cleanup).toBe("removed")
    await expectNoPodResources(fixture.attemptId)
    expect(await fixture.starts()).toEqual({ candidate: 0, gateway: 1 })
  }, 60_000)

  it("refuses inexact image references before reserving an attempt", async () => {
    const pi = await repoDigest(piImageName())
    const gateway = await repoDigest(gatewayImageName())
    const digest = pi.slice(pi.indexOf("@"))
    for (const [images, code] of [
      [{ candidateImage: `goppi-e1-other-repo${digest}` }, "IMAGE_UNAVAILABLE"],
      [{ candidateImage: `${piImageName()}${digest}` }, "IMAGE_IDENTITY_MISMATCH"],
      [
        { candidateImage: `${pi.slice(0, pi.indexOf("@"))}@sha256:${"f".repeat(64)}` },
        "IMAGE_UNAVAILABLE",
      ],
      // The same gateway image spelled with a tag beside its digest.
      [{ gatewayImage: gateway.replace("@", ":tagged@") }, "IMAGE_IDENTITY_MISMATCH"],
    ] as const) {
      const fixture = await createPiFixture({ fixture: writeFixture, ...images })
      expect(
        await createLocalDockerExecutor(fixture.executorInput).executeTaskWorldPi(
          fixture.request,
          confirm,
        ),
      ).toMatchObject({ kind: "unavailable", code })
      expect(await hasDockerAttemptState(fixture.projectRoot, fixture.attemptId)).toBe(false)
      await expectNoPodResources(fixture.attemptId)
      expect(await fixture.starts()).toEqual({ candidate: 0, gateway: 0 })
    }
  }, 60_000)

  it("recovers a killed owner after the candidate started without starting anything again", async () => {
    const fixture = await createPiFixture({
      fixture: sleepFixture,
      workloadTimeoutMs: 120_000,
    })
    const requestPath = join(fixture.root, "worker-request.json")
    await writeFile(requestPath, JSON.stringify(fixture.request), { mode: 0o600 })
    const worker = fork(
      new URL("./task-world-pi-attempt-worker.ts", import.meta.url),
      [fixture.projectRoot, fixture.workspaceRoot, fixture.dockerWrapper, requestPath],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
    )
    workers.add(worker)
    await waitForMessage(worker, "ready")
    worker.send({ type: "start" })
    await waitFor(
      async () =>
        (await docker([
          "ps",
          "-q",
          "--filter",
          `label=dev.goppi.attempt=${fixture.attemptId}`,
          "--filter",
          "label=dev.goppi.role=candidate",
          "--filter",
          "status=running",
        ])) !== "",
    )
    const executor = createLocalDockerExecutor(fixture.executorInput)
    expect(await executor.recoverTaskWorldPi(fixture.attemptId)).toEqual({
      kind: "unavailable",
      code: "OWNER_ALIVE",
      retryable: true,
    })
    worker.kill("SIGKILL")
    await new Promise<void>((resolveExit) => {
      if (worker.exitCode !== null || worker.signalCode !== null) resolveExit()
      else worker.once("exit", () => resolveExit())
    })
    const recovered = await executor.recoverTaskWorldPi(fixture.attemptId)
    expect(recovered).toMatchObject({
      kind: "recovered",
      output_available: false,
      cleanup: "removed",
      receipt: { termination_reason: "outcome_unknown_after_start", output_available: false },
    })
    const journal = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.attemptId,
    )
    expect(journal?.pod?.gatewayTerminal?.state).toBe("killed")
    expect(journal?.pod?.ledger?.status).toBe("collected")
    expect(journal?.pod?.volumeRemoval?.state).toBe("removed")
    await expectNoPodResources(fixture.attemptId)
    expect(await executor.executeTaskWorldPi(fixture.request, confirm)).toMatchObject({
      kind: "recorded",
      receipt: { termination_reason: "outcome_unknown_after_start" },
      cleanup: "removed",
    })
    expect(await executor.recoverTaskWorldPi(fixture.attemptId)).toMatchObject({ kind: "recorded" })
    expect(await fixture.starts()).toEqual({ candidate: 1, gateway: 1 })
  }, 120_000)

  it("stops an exact-label candidate renamed before its id was journaled", async () => {
    const fixture = await createPiFixture({
      fixture: sleepFixture,
      hook: "candidate-create-crash",
      workloadTimeoutMs: 120_000,
    })
    const requestPath = join(fixture.root, "worker-request.json")
    await writeFile(requestPath, JSON.stringify(fixture.request), { mode: 0o600 })
    const worker = fork(
      new URL("./task-world-pi-attempt-worker.ts", import.meta.url),
      [fixture.projectRoot, fixture.workspaceRoot, fixture.dockerWrapper, requestPath],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
    )
    workers.add(worker)
    await waitForMessage(worker, "ready")
    worker.send({ type: "start" })
    await new Promise<void>((resolveExit) => {
      if (worker.exitCode !== null || worker.signalCode !== null) resolveExit()
      else worker.once("exit", () => resolveExit())
    })

    const reader = await openDockerAttemptReader(fixture.projectRoot)
    const before = await reader.inspect(fixture.attemptId)
    expect(before?.container).toBeNull()
    expect(before?.receipt).toBeNull()
    expect(before?.pod?.precreateCheck?.status).toBe("matches_request")
    const reservation = before?.reservation
    if (reservation?.schema !== "goppi.docker_attempt_reservation.v5")
      throw new Error("expected v5 Pi reservation")

    const exactFilters = [
      "--filter",
      "label=dev.goppi.managed=true",
      "--filter",
      `label=dev.goppi.attempt=${reservation.attempt_id}`,
      "--filter",
      `label=dev.goppi.request-digest=${reservation.request_digest}`,
      "--filter",
      `label=dev.goppi.owner-instance=${reservation.owner.instance_id}`,
      "--filter",
      `label=dev.goppi.project-scope=${reservation.project_scope_id}`,
      "--filter",
      "label=dev.goppi.role=candidate",
    ]
    const ownedId = await docker([
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--quiet",
      ...exactFilters,
    ])
    expect(ownedId).toMatch(/^[a-f0-9]{64}$/u)
    expect(await docker(["container", "inspect", "--format", "{{.Name}}", ownedId])).toBe(
      `/${reservation.container_name}-renamed`,
    )
    await docker(["start", ownedId])
    expect(await docker(["container", "inspect", "--format", "{{.State.Running}}", ownedId])).toBe(
      "true",
    )

    const foreignId = await docker([
      "create",
      "--name",
      reservation.container_name,
      "--label",
      "dev.goppi.managed=true",
      "--label",
      `dev.goppi.attempt=${reservation.attempt_id}`,
      "--label",
      `dev.goppi.request-digest=sha256:${"f".repeat(64)}`,
      "--label",
      `dev.goppi.owner-instance=${reservation.owner.instance_id}`,
      "--label",
      `dev.goppi.project-scope=${reservation.project_scope_id}`,
      "--label",
      "dev.goppi.role=candidate",
      "--entrypoint",
      "/bin/sh",
      reservation.image_repo_digest,
      "-c",
      "sleep 120",
    ])
    await docker(["start", foreignId])
    expect(await fixture.starts()).toEqual({ candidate: 0, gateway: 1 })

    const result = await createLocalDockerExecutor(fixture.executorInput).recoverTaskWorldPi(
      fixture.attemptId,
    )
    expect(result).toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    expect(await docker(["container", "inspect", "--format", "{{.State.Running}}", ownedId])).toBe(
      "false",
    )
    expect(
      await docker(["container", "inspect", "--format", "{{.State.Running}}", foreignId]),
    ).toBe("true")

    const after = await reader.inspect(fixture.attemptId)
    expect(after?.container).toBeNull()
    expect(after?.receipt).toBeNull()
    expect(after?.pod?.candidateCleaned).toBe(false)
    expect(await fixture.starts()).toEqual({ candidate: 0, gateway: 1 })
  }, 120_000)

  it("kills a candidate at the workload timeout and still collects the ledger", async () => {
    const fixture = await createPiFixture({ fixture: sleepFixture, workloadTimeoutMs: 15_000 })
    const result = await createLocalDockerExecutor(fixture.executorInput).executeTaskWorldPi(
      fixture.request,
      confirm,
    )
    expect(result).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "timeout" },
      cleanup: "removed",
    })
    const journal = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
      fixture.attemptId,
    )
    expect(journal?.pod?.gatewayTerminal?.state).toBe("killed")
    expect(journal?.pod?.ledger).toMatchObject({
      status: "collected",
      summary: { admitted: 1, upstream_completed: 1, unresolved: 0 },
    })
    expect(
      await (await openDockerAttemptReader(fixture.projectRoot)).readTaskWorldPiObservation(
        fixture.attemptId,
      ),
    ).toMatchObject({ termination_reason: "timeout", delta_status: "no_changes_observed" })
    await expectNoPodResources(fixture.attemptId)
    expect(await fixture.starts()).toEqual({ candidate: 1, gateway: 1 })
  }, 90_000)
})

describeDocker("task-world Pi candidate output record (real daemon, fixture provider)", () => {
  recordStartHolds()
  it("captures candidate output through attach while the none driver keeps no Docker log", async () => {
    const canary = "goppi-attach-only-canary-0123456789"
    const fixture = await createPiFixture({
      fixture: [{ kind: "final", text: canary }],
      hook: "candidate-logs",
    })
    const result = await createLocalDockerExecutor(fixture.executorInput).executeTaskWorldPi(
      fixture.request,
      confirm,
    )
    expect(result).toMatchObject({ kind: "observed", output_state: "available" })
    if (result.kind !== "observed" || result.output_state !== "available") return
    expect(result.output.stdout.exactText()).toContain(canary)
    const logs = await fixture.candidateLog()
    expect(logs.status).not.toBe(0)
    expect(logs.stdout).not.toContain(canary)
    expect(logs.stderr).toContain("logging driver")
    await expectNoPodResources(fixture.attemptId)
  }, 120_000)

  it("withholds the candidate output that holds the gateway's credential, and stores no form of it", async () => {
    // A later profile whose gateway holds the provider key; here the candidate reads the same value.
    profile.gatewayCredentials = ["EXAMPLE_PROVIDER_API_KEY"]
    const canary = "goppi-canary-?>~0123456789/abcdef+"
    const fixture = await createPiFixture({
      fixture: [
        { kind: "tool_call", tool: "read", arguments: { path: "src/canary.txt" } },
        { kind: "final", text: "done" },
      ],
      files: { "src/canary.txt": `${canary}\n` },
    })
    const result = await createLocalDockerExecutor(fixture.executorInput).executeTaskWorldPi(
      fixture.request,
      { ...confirm, gatewayEnvironment: { EXAMPLE_PROVIDER_API_KEY: canary } },
    )
    expect(result).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "completed", exit_code: 0, output_available: true },
    })
    if (result.kind !== "observed") return
    // Pi's JSON stream carries the read step's result, so the canary reached the candidate output
    // (`withheld` below), so callers receive an explicit state instead of digest-mismatched bytes.
    expect(result).toMatchObject({ output_state: "credential_withheld", output: null })
    const reader = await openDockerAttemptReader(fixture.projectRoot)
    expect(await reader.readTaskWorldPiCandidateOutput(fixture.attemptId)).toMatchObject({
      kind: "withheld",
      content_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    })
    const goppi = join(fixture.projectRoot, ".goppi")
    for (const entry of await readdir(goppi, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const bytes = await readFile(join(entry.parentPath, entry.name))
      const base64 = Buffer.from(canary).toString("base64")
      for (const form of [
        canary,
        base64,
        base64.replace(/=+$/u, ""),
        Buffer.from(canary).toString("base64url"),
        encodeURIComponent(canary),
      ])
        expect(bytes.includes(form), `${entry.name} holds ${form}`).toBe(false)
    }
    await expectNoPodResources(fixture.attemptId)
  }, 120_000)
})

type PiFixtureOptions = Readonly<{
  fixture: readonly TaskWorldPiFixtureStep[]
  /** More base files of the workspace, by path. */
  files?: Readonly<Record<string, string>>
  hook?: "precreate-content" | "postcreate-inode" | "candidate-logs" | "candidate-create-crash"
  candidateImage?: string
  gatewayImage?: string
  workloadTimeoutMs?: number
}>

async function createPiFixture(options: PiFixtureOptions) {
  if (process.getuid === undefined || process.getgid === undefined)
    throw new Error("TASK_WORLD_PI_TEST_REQUIRES_POSIX_UID")
  const user = { uid: process.getuid(), gid: process.getgid() }
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e1-"))
  roots.add(root)
  const attemptId = `pi-${randomBytes(16).toString("hex")}`
  attempts.add(attemptId)
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "attempts")
  const workspace = join(workspaceRoot, attemptId, "workspace")
  const controls = join(workspaceRoot, attemptId, "controls")
  await mkdir(projectRoot, { mode: 0o700 })
  await mkdir(join(workspace, "src"), { recursive: true, mode: 0o700 })
  await chown(workspace, user.uid, user.gid)
  await mkdir(join(workspace, ".git"), { mode: 0o700 })
  await writeFile(join(workspace, ".git", "config"), "private-host-only")
  await writeFile(join(workspace, "src/state.js"), "export const state = 'broken'\n", {
    mode: 0o644,
  })
  for (const [path, content] of Object.entries(options.files ?? {}))
    await writeFile(join(workspace, path), content, { mode: 0o644 })
  await mkdir(controls, { mode: 0o755 })
  const models = JSON.stringify({
    providers: {
      [TASK_WORLD_PI_GATEWAY_PROVIDER_ID]: {
        baseUrl: "http://127.0.0.1:8080/v1",
        api: "openai-completions",
        apiKey: "goppi-gateway-held",
        models: [syntheticPiModel(128)],
      },
    },
  })
  const settings = JSON.stringify({
    retry: { enabled: false, maxRetries: 0, provider: { timeoutMs: 20_000, maxRetries: 0 } },
    compaction: { enabled: false },
  })
  await writeFile(join(controls, "models.json"), models, { mode: 0o444 })
  await writeFile(join(controls, "settings.json"), settings, { mode: 0o444 })
  await chmod(controls, 0o755)
  const dockerWrapper = join(root, "docker-wrapper.mjs")
  const startLog = join(root, "starts.log")
  const candidateLog = join(root, "candidate-logs.json")
  await writeFile(dockerWrapper, wrapperScript(startLog, candidateLog, workspace, options.hook), {
    mode: 0o700,
  })
  await chmod(dockerWrapper, 0o700)
  const request: TaskWorldPiDockerRequestV5 = taskWorldPiRequest({
    attemptId,
    workspacePath: workspace,
    workspaceIdentity: identity(workspace),
    baseFiles: scanTaskWorldWorkspace(workspace).files,
    allowedWritePaths: ["src/state.js"],
    controlsPath: controls,
    controlsIdentity: identity(controls),
    modelsSha256: sha256(models),
    settingsSha256: sha256(settings),
    user,
    userNamespace: await testDockerUserNamespace(),
    candidateImage: options.candidateImage ?? (await repoDigest(piImageName())),
    gatewayImage: options.gatewayImage ?? (await repoDigest(gatewayImageName())),
    fixture: options.fixture,
    workloadTimeoutMs: options.workloadTimeoutMs ?? 60_000,
    deadlineMs: (options.workloadTimeoutMs ?? 60_000) + 120_000,
  })
  return {
    root,
    attemptId,
    projectRoot,
    workspaceRoot,
    workspace,
    request,
    dockerWrapper,
    executorInput: { projectRoot, workspaceRoot, dockerExecutable: dockerWrapper },
    candidateLog: async () =>
      JSON.parse(await readFile(candidateLog, "utf8")) as {
        status: number | null
        stdout: string
        stderr: string
      },
    /** `docker start` calls per container identity journaled as `10` and `07`. */
    starts: async () => {
      const lines = await readFile(startLog, "utf8").catch(() => "")
      const started = lines
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
      const journal = await (await openDockerAttemptReader(projectRoot))
        .inspect(attemptId)
        .catch(() => null)
      const candidateId = journal?.container?.container_id
      const gatewayId = journal?.pod?.gateway?.container_id
      const count = (id: string | undefined) =>
        started.filter((argv) => id !== undefined && argv.at(-1) === id).length
      // Any other start is the read-only ledger collector's attach form, never a pod role.
      for (const argv of started.filter(
        (entry) => ![candidateId, gatewayId].includes(entry.at(-1)),
      ))
        expect(argv).toEqual(["start", "--attach", expect.stringMatching(/^[a-f0-9]{64}$/u)])
      return { candidate: count(candidateId), gateway: count(gatewayId) }
    },
  }
}

/** Counts every `docker start` and injects a workspace change at a fixed lifecycle point. */
function wrapperScript(
  startLog: string,
  candidateLog: string,
  workspace: string,
  hook: PiFixtureOptions["hook"],
): string {
  return [
    `#!${process.execPath}`,
    'import { appendFileSync, cpSync, renameSync, writeFileSync } from "node:fs"',
    'import { spawnSync } from "node:child_process"',
    "const argv = process.argv.slice(2)",
    `if (argv[0] === 'start') appendFileSync(${JSON.stringify(startLog)}, JSON.stringify(argv) + '\\n')`,
    hook === "precreate-content"
      ? `if (argv[0] === 'volume' && argv[1] === 'create') appendFileSync(${JSON.stringify(join(workspace, "src/state.js"))}, '// changed\\n')`
      : "",
    `const result = spawnSync(${JSON.stringify(dockerExecutable)}, argv, { stdio: 'inherit', env: process.env })`,
    "if (result.error) throw result.error",
    hook === "candidate-logs"
      ? `if (argv[0] === 'start' && argv.includes('--interactive')) { const logs = spawnSync(${JSON.stringify(dockerExecutable)}, ['logs', argv.at(-1)], { encoding: 'utf8' }); writeFileSync(${JSON.stringify(candidateLog)}, JSON.stringify({ status: logs.status, stdout: logs.stdout, stderr: logs.stderr })) }`
      : "",
    hook === "candidate-create-crash"
      ? `if (argv[0] === 'create' && argv.includes('dev.goppi.role=candidate')) { const name = argv[argv.indexOf('--name') + 1]; const renamed = spawnSync(${JSON.stringify(dockerExecutable)}, ['rename', name, name + '-renamed'], { stdio: 'inherit' }); if (renamed.status !== 0) process.exit(renamed.status ?? 1); process.kill(process.ppid, 'SIGKILL') }`
      : "",
    hook === "postcreate-inode"
      ? `if (argv[0] === 'create' && argv.includes('dev.goppi.role=candidate')) { renameSync(${JSON.stringify(workspace)}, ${JSON.stringify(`${workspace}-old`)}); cpSync(${JSON.stringify(`${workspace}-old`)}, ${JSON.stringify(workspace)}, { recursive: true }) }`
      : "",
    "process.exit(result.status ?? 1)",
    "",
  ].join("\n")
}

function identity(path: string): TaskWorldWorkspaceIdentity {
  const stats = lstatSync(path, { bigint: true })
  return {
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    mode: Number(stats.mode),
  }
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}

function piImageName(): string {
  return process.env["GOPPI_DOCKER_PI_IMAGE"] ?? "goppi-pi:1.8.0"
}

/** The pinned reference: a runner that pulls the image by digest has no local tag to resolve. */
function gatewayImageName(): string {
  return process.env["GOPPI_DOCKER_GATEWAY_IMAGE"] ?? TASK_WORLD_NODE_IMAGE
}

async function repoDigest(name: string): Promise<string> {
  const digests = JSON.parse(
    await docker(["image", "inspect", name, "--format", "{{json .RepoDigests}}"]),
  ) as unknown
  if (!Array.isArray(digests) || typeof digests[0] !== "string")
    throw new Error(`PINNED_IMAGE_REQUIRED: ${name}`)
  return digests[0]
}

async function docker(argv: readonly string[]): Promise<string> {
  const result = await execFileAsync(dockerExecutable, [...argv], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return result.stdout.trim()
}

async function expectNoPodResources(attemptId: string): Promise<void> {
  expect(await docker(["ps", "-aq", "--filter", `label=dev.goppi.attempt=${attemptId}`])).toBe("")
  expect(
    await docker(["volume", "ls", "-q", "--filter", `label=dev.goppi.attempt=${attemptId}`]),
  ).toBe("")
}

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 200))
  }
  throw new Error("CONDITION_TIMEOUT")
}

async function waitForMessage(worker: ChildProcess, type: string): Promise<void> {
  await new Promise<void>((resolveMessage, reject) => {
    const timeout = setTimeout(() => reject(new Error(`worker did not report ${type}`)), 20_000)
    worker.on("message", (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "type" in message &&
        message.type === type
      ) {
        clearTimeout(timeout)
        resolveMessage()
      }
    })
    worker.once("exit", (code, signal) => {
      clearTimeout(timeout)
      reject(new Error(`worker exited before ${type}: code=${String(code)} signal=${signal}`))
    })
  })
}
