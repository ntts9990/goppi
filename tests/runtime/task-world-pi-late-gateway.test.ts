import { once } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { CapturedStream } from "../../src/runtime/captured-stream.js"
import {
  captureDockerDaemonSession,
  confirmDockerDaemonSession,
  type DockerCliResult,
  readDockerContextEndpoint,
  runDockerCli,
} from "../../src/runtime/docker-cli.js"
import { taskWorldPiLiveAttemptOutcome } from "../../src/runtime/docker-pi-live-journal.js"
import {
  executeTaskWorldPiLivePod,
  recoverTaskWorldPiLivePod,
} from "../../src/runtime/docker-pi-live-pod-owner.js"
import {
  createDockerAttemptStore,
  dockerRecoveryAuthority,
  openDockerAttemptReader,
} from "../../src/runtime/docker-store.js"
import {
  createTaskWorldWorkspaceVolume,
  seedTaskWorldWorkspaceVolume,
  startTaskWorldWorkspaceHolder,
} from "../../src/runtime/docker-workspace-volume.js"
import { checkTaskWorldPiLiveRelayInspection } from "../../src/runtime/task-world-pi-live-attempt.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { FAKE_PROVIDER_KEY } from "../support/provider-text-scan.js"
import { interruptAfterGatewayCreate } from "./interrupted-pi-gateway-create.js"
import { taskWorldPiLiveRequest } from "./task-world-pi-live-request-fixture.js"

vi.mock("../../src/runtime/docker-cli.js", { spy: true })
vi.mock("../../src/runtime/docker-store.js", { spy: true })
vi.mock("../../src/runtime/docker-workspace-volume.js", { spy: true })
vi.mock("../../src/runtime/task-world-pi-live-attempt.js", { spy: true })
vi.mock("../../src/runtime/docker-workspace-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/runtime/docker-workspace-source.js")>()),
  validTaskWorldWorkspaceSource: () => true,
  validTaskWorldPiControlsSource: async () => true,
}))

const IMAGE_ID = `sha256:${"a".repeat(64)}`
const GATEWAY_ID = "b".repeat(64)
const RELAY_ID = "c".repeat(64)
const BINDING = { context_name: "test-context", engine_id: "test-engine" }
const TIMEOUT = 20_000
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function completed(body = "", error = ""): DockerCliResult {
  return {
    kind: "completed",
    exitCode: error === "" ? 0 : 1,
    stdout: CapturedStream.of(Buffer.from(body)),
    stderr: CapturedStream.of(Buffer.from(error)),
  }
}

function labels(argv: readonly string[]) {
  return Object.fromEntries(
    argv.filter((_value, index) => argv[index - 1] === "--label").map((value) => value.split("=")),
  )
}

async function fixture(
  options: Readonly<{
    createReply?: "created" | "rejected" | "conflict"
    abortDuringCleanup?: boolean
    failOutcomeWrite?: boolean
  }> = {},
) {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-858-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const projectRoot = join(root, "project")
  await mkdir(projectRoot, { mode: 0o700 })
  const store = await createDockerAttemptStore(projectRoot)
  const ownerStore = options.failOutcomeWrite
    ? {
        ...store,
        async persistTaskWorldPiLiveGatewayReconciliation() {
          throw Object.assign(new Error("test write failed"), { code: "EIO" })
        },
      }
    : store
  const executable = "fake-docker"
  const socket = join(root, "e.sock")
  const context = {
    getStore: async () => store,
    executable,
    roots: { projectRoot, workspaceRoot: root },
  }
  const request = taskWorldPiLiveRequest({
    workspaceIdentity: {
      dev: "1",
      ino: "2",
      uid: process.geteuid?.() ?? 501,
      gid: 20,
      mode: 16832,
    },
    dockerCliTimeoutMs: TIMEOUT,
  })
  const journalPath = join(projectRoot, ".goppi", "docker-attempts", request.attempt_id)
  const engineCreate = Promise.withResolvers<void>()
  const abort = new AbortController()
  let gatewayName: string | null = null
  let gatewayLabels: Record<string, string> = {}
  let gatewayVisible = false
  let failedLookup = false
  let gatewaySurvivesRemoval = false
  let sawSyntheticCredential = false
  let relayName: string | null = null
  let relayLabels: Record<string, string> = {}
  const volumes = new Map<string, Record<string, string>>()
  const networks = new Map<
    string,
    { Id: string; Driver: string; Internal: boolean; Labels: Record<string, string> }
  >()
  const removed: string[] = []
  const gatewayLooks: Array<"missing" | "visible"> = []
  const server = createServer((incoming, response) => {
    if (incoming.url === "/_ping") return response.end("OK")
    if (incoming.url === "/version")
      return response.end(JSON.stringify({ ApiVersion: "1.56", MinAPIVersion: "1.40" }))
    if (incoming.url === "/v1.44/info")
      return response.end(JSON.stringify({ ID: BINDING.engine_id }))
    if (incoming.method !== "POST" || !incoming.url?.startsWith("/v1.44/containers/create?name="))
      return response.writeHead(404).end()
    gatewayName = new URL(incoming.url, "http://engine.invalid").searchParams.get("name")
    let body = ""
    incoming.setEncoding("utf8")
    incoming.on("data", (chunk: string) => {
      body += chunk
    })
    incoming.on("end", () => {
      const value = JSON.parse(body) as { Labels: Record<string, string>; Env: string[] }
      gatewayLabels = value.Labels
      sawSyntheticCredential = value.Env.includes(`EXAMPLE_PROVIDER_API_KEY=${FAKE_PROVIDER_KEY}`)
      if (options.createReply === "created") {
        gatewayVisible = true
        response.writeHead(201).end(JSON.stringify({ Id: GATEWAY_ID }))
      } else if (options.createReply === "rejected") {
        response.writeHead(404).end()
      } else if (options.createReply === "conflict") {
        gatewayVisible = true
        gatewayLabels = {}
        response.writeHead(409).end()
      }
      engineCreate.resolve()
      // The daemon can finish creating the container after the client's deadline closes the socket.
    })
    return undefined
  })
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  server.listen(socket)
  await once(server, "listening")
  vi.mocked(captureDockerDaemonSession).mockResolvedValue({
    kind: "ready",
    session: { binding: BINDING, executable },
  })
  vi.mocked(confirmDockerDaemonSession).mockResolvedValue(true)
  vi.mocked(readDockerContextEndpoint).mockResolvedValue(`unix://${socket}`)
  vi.mocked(dockerRecoveryAuthority).mockReturnValue({ kind: "authorized" })
  vi.mocked(checkTaskWorldPiLiveRelayInspection).mockReturnValue(true)
  vi.mocked(createTaskWorldWorkspaceVolume).mockResolvedValue({ kind: "created" })
  vi.mocked(startTaskWorldWorkspaceHolder).mockResolvedValue({
    kind: "started",
    holderId: "d".repeat(64),
  })
  vi.mocked(seedTaskWorldWorkspaceVolume).mockResolvedValue({
    kind: "seeded",
    usage: { pages: 1, entries: 2 },
  })
  vi.mocked(runDockerCli).mockImplementation(async ({ argv }) => {
    const [command, action] = argv
    const target = argv.at(-1) ?? ""
    switch (command) {
      case "version":
        return completed("29.0.0")
      case "image":
        return completed(
          JSON.stringify([
            { Id: IMAGE_ID, Os: "linux", Architecture: "arm64", RepoDigests: [target] },
          ]),
        )
      case "network":
        if (action === "create") {
          const id = (argv.includes("--internal") ? "1" : "2").repeat(64)
          networks.set(target, {
            Id: id,
            Driver: "bridge",
            Internal: argv.includes("--internal"),
            Labels: labels(argv),
          })
          return completed(id)
        }
        if (action === "connect") return completed()
        if (action === "rm") {
          networks.delete(target)
          return completed(target)
        }
        return networks.has(target)
          ? completed(JSON.stringify([{ ...networks.get(target), Name: target }]))
          : completed("", "network not found")
      case "volume":
        if (action === "create") {
          volumes.set(target, labels(argv))
          return completed(target)
        }
        if (action === "rm") {
          volumes.delete(target)
          return completed(target)
        }
        return volumes.has(target)
          ? completed(JSON.stringify([{ Name: target, Labels: volumes.get(target) }]))
          : completed("", "no such volume")
      case "create":
        relayName = argv[argv.indexOf("--name") + 1] ?? null
        relayLabels = labels(argv)
        return completed(RELAY_ID)
      case "start":
        return completed()
      case "logs":
        return completed("goppi-relay-ready\n")
      case "container": {
        if (action === "rm") {
          removed.push(target)
          if (target === GATEWAY_ID && !gatewaySurvivesRemoval) gatewayVisible = false
          if (target === RELAY_ID) relayName = null
          return completed(target)
        }
        if (action !== "inspect") throw new Error("unexpected container operation")
        const gateway = target === gatewayName || target === GATEWAY_ID
        if (gateway) {
          if (failedLookup) return completed("", "daemon unavailable")
          gatewayLooks.push(gatewayVisible ? "visible" : "missing")
          if (options.abortDuringCleanup && gatewayLooks.length === 3) abort.abort()
        }
        const relay = relayName !== null && [RELAY_ID, relayName].includes(target)
        if ((!gateway || !gatewayVisible) && !relay) return completed("", "No such container")
        const never = "0001-01-01T00:00:00Z"
        const timestamp = "2026-11-18T00:00:00Z"
        return completed(
          JSON.stringify({
            id: gateway ? GATEWAY_ID : RELAY_ID,
            image_id: IMAGE_ID,
            name: gateway ? gatewayName : relayName,
            labels: gateway ? gatewayLabels : relayLabels,
            running: false,
            exit_code: 0,
            oom_killed: false,
            start_error: false,
            started_at: gateway ? never : timestamp,
            finished_at: gateway ? never : timestamp,
            created_at: timestamp,
          }),
        )
      }
      default:
        throw new Error("unexpected Docker operation")
    }
  })
  return {
    async run(interrupted?: "legacy" | "current") {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const storeForRun =
        interrupted === undefined
          ? ownerStore
          : interruptAfterGatewayCreate(ownerStore, interrupted === "legacy")
      const run = executeTaskWorldPiLivePod(
        { ...context, getStore: async () => storeForRun },
        request,
        {
          confirmBinding: () => true,
          privateEnvironment: () => ({ EXAMPLE_PROVIDER_API_KEY: FAKE_PROVIDER_KEY }),
          signal: abort.signal,
        },
      )
      await Promise.race([
        engineCreate.promise,
        run.then(() => {
          throw new Error("no Engine create")
        }),
      ])
      if (options.createReply === undefined) await vi.advanceTimersByTimeAsync(TIMEOUT)
      return run
    },
    appear(owned = true) {
      gatewayVisible = true
      if (!owned) gatewayLabels["dev.goppi.owner-instance"] = "unrelated-owner"
    },
    disappear() {
      gatewayVisible = false
    },
    failLookup(fail: boolean) {
      failedLookup = fail
    },
    letGatewaySurviveRemoval(survives: boolean) {
      gatewaySurvivesRemoval = survives
    },
    recoveryMissingPath: join(journalPath, "56-gateway-recovery-missing.json"),
    createRejectedPath: join(journalPath, "07-gateway-create-rejected.json"),
    recover: () => recoverTaskWorldPiLivePod(context, request.attempt_id),
    read: () => store.inspectTaskWorldPiLive(request.attempt_id),
    async evidence() {
      const evidence = await (await openDockerAttemptReader(projectRoot)).inspectPiLiveEvidence(
        request.attempt_id,
      )
      if (evidence.kind !== "present") throw new Error("missing attempt evidence")
      return evidence
    },
    get cancelled() {
      return abort.signal.aborted
    },
    get sawSyntheticCredential() {
      return sawSyntheticCredential
    },
    get gatewayVisible() {
      return gatewayVisible
    },
    gatewayLooks,
    removed,
    async hasCredentialInRecords() {
      const files = await readdir(projectRoot, { recursive: true, withFileTypes: true })
      for (const entry of files) {
        if (
          entry.isFile() &&
          (await readFile(join(entry.parentPath, entry.name), "utf8")).includes(FAKE_PROVIDER_KEY)
        )
          return true
      }
      return false
    },
  }
}

it("recovers a late gateway from an interrupted legacy create with no outcome marker", async () => {
  const pod = await fixture()
  expect(await pod.run("legacy")).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
  expect(pod.sawSyntheticCredential).toBe(true)
  const before = await pod.read()
  expect(before).toMatchObject({
    receipt: null,
    cleanup: "pending",
    journal: {
      gatewayCreated: { create_outcome: "outcome_unconfirmed", container_id: null },
      gatewayCleaned: null,
    },
  })
  expect(before?.gatewayCreateUnconfirmed).toBeUndefined()
  expect(pod.gatewayLooks).toEqual(["missing"])

  const first = await pod.recover()
  const stillAbsent = await pod.read()
  pod.appear()
  const second = await pod.recover()
  expect({
    first: first.kind,
    whileAbsent: stillAbsent?.cleanup,
    second: second.kind,
    visible: pod.gatewayVisible,
  }).toEqual({
    first: "unavailable",
    whileAbsent: "pending",
    second: "recovered",
    visible: false,
  })
  expect(first).toMatchObject({ detail: "GATEWAY_CREATE_CLEANUP_UNCONFIRMED" })
  expect(stillAbsent).toMatchObject({
    gatewayRecoveryMissing: true,
    journal: { gatewayCleaned: null },
  })
  expect(second).toMatchObject({ cleanup: "removed" })
  expect(await pod.recover()).toMatchObject({ kind: "recorded", cleanup: "removed" })
  expect(pod.removed.filter((id) => id === GATEWAY_ID)).toEqual([GATEWAY_ID])
  expect(await pod.hasCredentialInRecords()).toBe(false)
})

it.each(["rejected", "conflict"] as const)(
  "keeps repeated missing recoveries pending for a legacy %s reply with no proof",
  async (createReply) => {
    const pod = await fixture({ createReply })
    expect(await pod.run("legacy")).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
    pod.disappear()
    for (let recovery = 0; recovery < 2; recovery += 1) {
      expect(await pod.recover()).toMatchObject({
        kind: "unavailable",
        detail: "GATEWAY_CREATE_CLEANUP_UNCONFIRMED",
      })
      expect(await pod.read()).toMatchObject({
        cleanup: "pending",
        gatewayRecoveryMissing: true,
        journal: { gatewayCleaned: null },
      })
    }
    expect(pod.removed).not.toContain(GATEWAY_ID)
  },
)

it("recovers an owned gateway that appears after the create deadline and initial cleanup", async () => {
  const pod = await fixture()
  const run = await pod.run()
  expect(run).toMatchObject({ kind: "unavailable", detail: "DOCKER_ENGINE_TIMEOUT" })
  expect(pod.sawSyntheticCredential).toBe(true)
  expect(pod.gatewayLooks).toEqual(["missing", "missing", "missing"])
  const before = await pod.read()
  expect(before?.journal.gatewayCreated).toMatchObject({
    create_outcome: "outcome_unconfirmed",
    container_id: null,
  })
  expect(before?.journal.gatewayTerminal).toMatchObject({ state: "missing" })
  pod.appear()
  const recovered = await pod.recover()
  expect(await pod.hasCredentialInRecords()).toBe(false)
  expect(
    [run, recovered].every((answer) => !JSON.stringify(answer).includes(FAKE_PROVIDER_KEY)),
  ).toBe(true)
  expect({
    initialCleanup: before?.cleanup,
    recovery: recovered.kind,
    gatewayVisible: pod.gatewayVisible,
  }).toEqual({
    initialCleanup: "pending",
    recovery: "recovered",
    gatewayVisible: false,
  })
  expect(recovered).toMatchObject({ cleanup: "removed" })
  expect((await pod.read())?.journal.gatewayCleaned).toMatchObject({ disposition: "removed_now" })
  const lookCount = pod.gatewayLooks.length
  expect(await pod.recover()).toMatchObject({ kind: "recorded", cleanup: "removed" })
  expect(pod.gatewayLooks).toHaveLength(lookCount)
  expect(pod.removed.filter((id) => id === GATEWAY_ID)).toEqual([GATEWAY_ID])
})

it("stops the owner before inspecting the gateway when the unconfirmed-create write fails", async () => {
  const pod = await fixture({ failOutcomeWrite: true })
  expect(await pod.run()).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
  expect(pod.gatewayLooks).toEqual([])
  expect(await pod.read()).toMatchObject({ cleanup: "pending", journal: { gatewayCreated: null } })
  expect(await pod.recover()).toMatchObject({
    kind: "unavailable",
    detail: "GATEWAY_CREATE_CLEANUP_UNCONFIRMED",
  })
})

it.each([
  { version: "current", checked: false },
  { version: "current", checked: true },
  { version: "legacy", checked: true },
] as const)(
  "preserves a same-name foreign gateway in a $version journal, prior missing recovery: $checked",
  async ({ version, checked }) => {
    const pod = await fixture()
    await pod.run(version === "legacy" ? "legacy" : undefined)
    if (checked)
      expect(await pod.recover()).toMatchObject({
        kind: "unavailable",
        detail: "GATEWAY_CREATE_CLEANUP_UNCONFIRMED",
      })
    pod.appear(false)
    expect(await pod.recover()).toMatchObject({
      kind: "unavailable",
      code: "RESOURCE_OWNERSHIP_MISMATCH",
      detail: "GATEWAY_NOT_OWNED",
    })
    expect(pod.gatewayVisible).toBe(true)
    expect(pod.removed).not.toContain(GATEWAY_ID)
    expect(await pod.read()).toMatchObject({
      cleanup: "pending",
      journal: { gatewayCleaned: null },
    })
    expect((await pod.read())?.gatewayRecoveryMissing).toBe(checked ? true : undefined)
  },
)

it("requires observed removal even after Docker accepted the remove command", async () => {
  const pod = await fixture()
  await pod.run()
  pod.appear()
  pod.letGatewaySurviveRemoval(true)
  expect(await pod.recover()).toMatchObject({
    kind: "unavailable",
    detail: "GATEWAY_REMOVAL_UNCONFIRMED",
  })
  expect(await pod.read()).toMatchObject({ cleanup: "pending", journal: { gatewayCleaned: null } })
  expect(pod.gatewayVisible).toBe(true)
  pod.letGatewaySurviveRemoval(false)
  expect(await pod.recover()).toMatchObject({ kind: "recovered", cleanup: "removed" })
})

it("finishes each missing-gateway recovery without certifying absence or changing evidence", async () => {
  const pod = await fixture()
  await pod.run()
  const before = await pod.evidence()
  expect(before.value.gatewayRecoveryMissing).toBeUndefined()
  expect(before.value.gatewayCreateUnconfirmed).toBe(true)
  expect(
    before.record_digests.some(({ path }) => path.endsWith("07-gateway-create-unconfirmed.json")),
  ).toBe(false)
  for (const lookCount of [4, 5]) {
    expect(await pod.recover()).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
      detail: "GATEWAY_CREATE_CLEANUP_UNCONFIRMED",
    })
    expect(pod.gatewayLooks).toHaveLength(lookCount)
    const after = await pod.evidence()
    expect(after.value).toMatchObject({ gatewayRecoveryMissing: true, cleanup: "pending" })
    expect(after.snapshot_digest).toBe(before.snapshot_digest)
    expect(after.record_digests).toEqual(before.record_digests)
    expect(taskWorldPiLiveAttemptOutcome(after.value.journal)).toEqual(
      taskWorldPiLiveAttemptOutcome(before.value.journal),
    )
  }
  pod.appear()
  expect(await pod.recover()).toMatchObject({ kind: "recovered", cleanup: "removed" })
  expect((await pod.read())?.gatewayRecoveryMissing).toBeUndefined()
})

it("does not count an unavailable daemon or failed lookup as a missing gateway", async () => {
  const pod = await fixture()
  await pod.run()
  vi.mocked(confirmDockerDaemonSession).mockResolvedValueOnce(false)
  expect(await pod.recover()).toMatchObject({
    kind: "unavailable",
    detail: "DOCKER_DAEMON_BINDING_MISMATCH",
  })
  expect((await pod.read())?.gatewayRecoveryMissing).toBeUndefined()
  pod.failLookup(true)
  expect(await pod.recover()).toMatchObject({
    kind: "unavailable",
    detail: "GATEWAY_INSPECT_UNAVAILABLE",
  })
  expect((await pod.read())?.gatewayRecoveryMissing).toBeUndefined()
  pod.failLookup(false)
  expect(await pod.recover()).toMatchObject({
    kind: "unavailable",
    detail: "GATEWAY_CREATE_CLEANUP_UNCONFIRMED",
  })
  expect((await pod.read())?.gatewayRecoveryMissing).toBe(true)
})

it("never uses an empty, malformed or oversized recovery record to skip the lookup", async () => {
  const pod = await fixture()
  await pod.run()
  const before = await pod.evidence()
  for (const bytes of [0, 256, 257]) {
    const invalid = " ".repeat(bytes)
    await writeFile(pod.recoveryMissingPath, invalid, { mode: 0o600 })
    const evidence = await pod.evidence()
    expect(evidence.value.gatewayRecoveryMissing).toBeUndefined()
    expect(evidence.snapshot_digest).toBe(before.snapshot_digest)
  }
  expect(await pod.recover()).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
  expect(pod.gatewayLooks).toHaveLength(4)
  expect((await pod.read())?.cleanup).toBe("pending")
  expect(await readFile(pod.recoveryMissingPath, "utf8")).toHaveLength(257)
})

it("leaves recovery available when the caller cancels during initial cleanup", async () => {
  const pod = await fixture({ abortDuringCleanup: true })
  expect(await pod.run()).toMatchObject({ kind: "unavailable", detail: "DOCKER_ENGINE_TIMEOUT" })
  expect(pod.cancelled).toBe(true)
  expect(await pod.read()).toMatchObject({ cleanup: "pending", journal: { gatewayCleaned: null } })
  pod.appear()
  expect(await pod.recover()).toMatchObject({ kind: "recovered", cleanup: "removed" })
})

it("removes a normally created gateway by ID and leaves the normal record format intact", async () => {
  const pod = await fixture({ createReply: "created" })
  // The fake CLI supplies the formatted ownership inspection, so the full config check refuses.
  expect(await pod.run()).toMatchObject({ kind: "unavailable", detail: "GATEWAY_CONFIG_MISMATCH" })
  expect(await pod.read()).toMatchObject({
    cleanup: "removed",
    journal: {
      gatewayCreated: { create_outcome: "created", container_id: GATEWAY_ID },
      gatewayCleaned: { disposition: "removed_now" },
    },
  })
  expect((await pod.read())?.gatewayRecoveryMissing).toBeUndefined()
})

it("keeps confirmed refusal records readable, including the old already-missing format", async () => {
  const pod = await fixture({ createReply: "rejected" })
  expect(await pod.run()).toMatchObject({
    kind: "unavailable",
    detail: "DOCKER_ENGINE_IMAGE_MISSING",
  })
  expect(await pod.read()).toMatchObject({
    cleanup: "removed",
    journal: {
      gatewayCreated: { create_outcome: "outcome_unconfirmed", container_id: null },
      gatewayCleaned: { disposition: "already_missing" },
    },
  })
  expect((await pod.read())?.gatewayRecoveryMissing).toBeUndefined()
  await rm(pod.createRejectedPath)
  const lookCount = pod.gatewayLooks.length
  const oldEvidence = await pod.evidence()
  expect(await pod.recover()).toMatchObject({ kind: "recorded", cleanup: "removed" })
  expect(pod.gatewayLooks).toHaveLength(lookCount)
  expect((await pod.evidence()).snapshot_digest).toBe(oldEvidence.snapshot_digest)
})

it.each(["rejected", "conflict"] as const)(
  "recovers an interrupted current %s reply proven to have created no gateway",
  async (createReply) => {
    const pod = await fixture({ createReply })
    expect(await pod.run("current")).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
    expect((await pod.read())?.gatewayCreateRejected).toBe(true)
    expect(
      (await pod.evidence()).record_digests.some(({ path }) =>
        path.endsWith("07-gateway-create-rejected.json"),
      ),
    ).toBe(false)
    pod.disappear()
    expect(await pod.recover()).toMatchObject({ kind: "recovered", cleanup: "removed" })
    expect(pod.removed).not.toContain(GATEWAY_ID)
    expect(await pod.recover()).toMatchObject({ kind: "recorded", cleanup: "removed" })
  },
)

it("requires a readable rejection record before settling an absent gateway", async () => {
  const pod = await fixture({ createReply: "rejected" })
  await pod.run("current")
  expect((await pod.read())?.gatewayCreateRejected).toBe(true)
  await writeFile(pod.createRejectedPath, " ".repeat(257))
  expect((await pod.read())?.gatewayCreateRejected).toBeUndefined()
  expect(await pod.recover()).toMatchObject({
    kind: "unavailable",
    detail: "GATEWAY_CREATE_CLEANUP_UNCONFIRMED",
  })
  expect(await pod.read()).toMatchObject({ cleanup: "pending", journal: { gatewayCleaned: null } })
})

it("settles a confirmed create conflict after the foreign container leaves", async () => {
  const pod = await fixture({ createReply: "conflict" })
  expect(await pod.run()).toMatchObject({
    kind: "unavailable",
    code: "RESOURCE_OWNERSHIP_MISMATCH",
    detail: "GATEWAY_NOT_OWNED",
  })
  expect((await pod.read())?.gatewayCreateUnconfirmed).toBeUndefined()
  expect(pod.removed).not.toContain(GATEWAY_ID)
  pod.disappear()
  expect(await pod.recover()).toMatchObject({ kind: "recovered", cleanup: "removed" })
  expect((await pod.read())?.gatewayRecoveryMissing).toBeUndefined()
})
