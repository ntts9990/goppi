import { type ChildProcess, fork } from "node:child_process"
import { once } from "node:events"
import { appendFile, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest, type ServerResponse } from "node:http"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import * as dockerCli from "../../src/runtime/docker-cli.js"
import { taskWorldPiLiveAttemptOutcome } from "../../src/runtime/docker-pi-live-journal.js"
import {
  executeTaskWorldPiLivePod,
  recoverTaskWorldPiLivePod,
} from "../../src/runtime/docker-pi-live-pod-owner.js"
import { createDockerAttemptStore, dockerContainerName } from "../../src/runtime/docker-store.js"
import { interruptAfterGatewayCreate } from "../runtime/interrupted-pi-gateway-create.js"
import { authority, leakStatus, SYNTHETIC_KEY } from "../runtime/task-world-pi-live-harness.js"
import { decodedLayers } from "../support/provider-text-scan.js"
import {
  attemptResources,
  createLivePodFixture,
  docker,
  finalStream,
  type LivePodFixture,
  livePodContext,
  removeAttemptResources,
  startLiveUpstream,
  toolCallStream,
  type UpstreamDial,
} from "./task-world-pi-live-pod-fixture.js"

// Opt-in: the v6 live pod owner end to end on a real daemon, under the TR3-F1 test profile (fake
// TLS upstream on this host, test CA, injected relay dial). The held key is synthetic.
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const fixtures = new Set<LivePodFixture>()
const workers = new Set<ChildProcess>()
const closers: Array<() => Promise<void>> = []
const options = {
  confirmBinding: () => true,
  privateEnvironment: () => ({ EXAMPLE_PROVIDER_API_KEY: SYNTHETIC_KEY }),
}

afterEach(async () => {
  for (const worker of workers) if (worker.exitCode === null) worker.kill("SIGKILL")
  workers.clear()
  for (const close of closers.splice(0)) await close()
  for (const fixture of fixtures) {
    await removeAttemptResources(fixture.attemptId)
    await rm(fixture.root, { recursive: true, force: true })
  }
  fixtures.clear()
})

type Reply = Readonly<{ status: number; body: string }> | "drop" | "hold"

/** A fake upstream answering each call in turn; `onCall` runs before the answer. */
async function upstream(
  replies: readonly Reply[],
  onCall?: (index: number) => Promise<void>,
): Promise<Awaited<ReturnType<typeof startLiveUpstream>>> {
  let calls = 0
  const held: ServerResponse[] = []
  const server = await startLiveUpstream((request, response) => {
    const index = calls
    calls += 1
    void (async () => {
      await onCall?.(index)
      const reply = replies[index] ?? { status: 500, body: "unexpected call" }
      if (reply === "drop") request.socket.destroy()
      else if (reply === "hold") held.push(response)
      else response.writeHead(reply.status, { "content-type": "text/event-stream" }).end(reply.body)
    })()
  })
  closers.push(async () => {
    for (const response of held) response.destroy()
    await server.close()
  })
  return server
}

async function fixtureFor(port: number, workloadTimeoutMs?: number): Promise<LivePodFixture> {
  const fixture = await createLivePodFixture({
    upstreamPort: port,
    ...(workloadTimeoutMs === undefined ? {} : { workloadTimeoutMs }),
  })
  fixtures.add(fixture)
  return fixture
}

async function journalOf(fixture: LivePodFixture) {
  const store = await createDockerAttemptStore(fixture.projectRoot)
  const snapshot = await store.inspectTaskWorldPiLive(fixture.attemptId)
  if (snapshot === null) throw new Error("journal missing")
  return snapshot
}

/** Every byte the attempt left on the host: its journal and its collected workspace. */
async function hostBytes(fixture: LivePodFixture): Promise<readonly Uint8Array[]> {
  const files: Uint8Array[] = []
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) files.push(await readFile(path))
    }
  }
  await walk(join(fixture.projectRoot, ".goppi/docker-attempts", fixture.attemptId))
  await walk(join(fixture.workspaceRoot, fixture.attemptId, "collected"))
  return files
}

type Result = Awaited<ReturnType<typeof executeTaskWorldPiLivePod>>

/** The answer as a caller sees it: its metadata and, when returned, the candidate's streams. */
function visibleBytes(result: Result): readonly Uint8Array[] {
  if (result.kind !== "observed") return [Buffer.from(canonicalJson(result))]
  const { output, process: _process, ...metadata } = result
  return [
    Buffer.from(canonicalJson(metadata)),
    ...(output === null ? [] : [output.stdout.bytes(), output.stderr.bytes()]),
  ]
}

function describeResult(result: Result): string {
  if (result.kind !== "observed") return canonicalJson(result)
  return (
    canonicalJson({ ...result, process: null, output: null }) +
    (result.output === null ? "" : `\nstderr: ${result.output.stderr.exactText()?.slice(0, 2_000)}`)
  )
}

/** Appends one run's time and exchange sizes where `GOPPI_TR3F2_MEASURE_FILE` names a file. */
async function measure(
  scenario: string,
  elapsedMs: number,
  snapshot: Awaited<ReturnType<typeof journalOf>>,
): Promise<void> {
  const target = process.env["GOPPI_TR3F2_MEASURE_FILE"]
  if (target === undefined) return
  await appendFile(
    target,
    `${JSON.stringify({ scenario, elapsedMs, ...exchangeBytes(snapshot) })}\n`,
  )
}

function exchangeBytes(snapshot: Awaited<ReturnType<typeof journalOf>>) {
  const exchange = snapshot.journal.exchange
  return {
    ledger_bytes: snapshot.journal.ledger?.size_bytes ?? null,
    slots: (exchange?.slots ?? []).map((slot) => ({
      request: slot.request,
      request_bytes: slot.request_side.state === "recorded" ? slot.request_side.size_bytes : null,
      response_bytes:
        slot.response_side.state === "recorded" ? slot.response_side.size_bytes : null,
      response_state: slot.response_side.state,
    })),
  }
}

describe.skipIf(!enabled)("v6 live Pi pod on Docker (test profile, synthetic key)", () => {
  it("completes cleanly: one gateway, key only in the gateway, every role removed", async () => {
    const started = Date.now()
    const inspections: Record<string, string> = {}
    let fixture: LivePodFixture | undefined
    const server = await upstream(
      [
        {
          status: 200,
          body: toolCallStream("write", {
            path: "src/state.js",
            content: "export const state = 'fixed'\n",
          }),
        },
        { status: 200, body: finalStream("done") },
      ],
      async (index) => {
        if (index !== 0 || fixture === undefined) return
        // While the pod runs: every container but the gateway is free of the key.
        const names = (await journalOf(fixture)).reservation.names
        for (const [role, name] of Object.entries({
          relay: names.relay,
          candidate: names.candidate,
          holder: names.holder,
          gateway: names.gateway,
        }))
          inspections[role] = await docker(["container", "inspect", name])
        for (const role of ["relay", "gateway"] as const)
          inspections[`${role}_logs`] = await docker(["logs", names[role]])
      },
    )
    fixture = await fixtureFor(server.port)
    const result = await executeTaskWorldPiLivePod(
      livePodContext(fixture, server.dial),
      fixture.request,
      options,
    )
    const elapsedMs = Date.now() - started
    expect(result, describeResult(result)).toMatchObject({
      kind: "observed",
      output_state: "available",
      receipt: { termination_reason: "completed", exit_code: 0 },
      cleanup: "removed",
    })
    const snapshot = await journalOf(fixture)
    expect(taskWorldPiLiveAttemptOutcome(snapshot.journal), server.route).toMatchObject({
      provider_contact: { state: "http_response_received", status: 200 },
      model_completion: { state: "complete", finish_reason: "stop" },
      q5: { state: "clean" },
      workspace_quota: { state: "within_limit" },
      collection: { state: "accepted" },
    })
    expect(server.calls).toHaveLength(2)
    expect(server.calls[0]?.headers.authorization).toBe(`Bearer ${SYNTHETIC_KEY}`)
    expect(
      await readFile(
        join(fixture.workspaceRoot, fixture.attemptId, "collected/src/state.js"),
        "utf8",
      ),
    ).toBe("export const state = 'fixed'\n")
    expect(
      (await stat(join(fixture.workspaceRoot, fixture.attemptId, "collected"))).mode & 0o777,
    ).toBe(0o700)
    expect(await attemptResources(fixture.attemptId)).toEqual([])
    for (const role of ["relay", "candidate", "holder", "relay_logs", "gateway_logs"])
      expect(leakStatus([Buffer.from(inspections[role] ?? "missing")]), role).toBe("clean")
    expect(inspections["gateway"]).toContain(`EXAMPLE_PROVIDER_API_KEY=${SYNTHETIC_KEY}`)
    expect(leakStatus([...(await hostBytes(fixture)), ...visibleBytes(result)])).toBe("clean")
    await measure("clean_completion", elapsedMs, snapshot)
  }, 600_000)

  /** Runs one attempt against `replies` and checks what every scenario must keep. */
  async function runScenario(
    scenario: string,
    replies: readonly Reply[],
  ): Promise<
    Readonly<{
      result: Result
      snapshot: Awaited<ReturnType<typeof journalOf>>
      files: readonly Uint8Array[]
      route: string
    }>
  > {
    const started = Date.now()
    const server = await upstream(replies)
    const fixture = await fixtureFor(server.port)
    const result = await executeTaskWorldPiLivePod(
      livePodContext(fixture, server.dial),
      fixture.request,
      options,
    )
    const snapshot = await journalOf(fixture)
    expect(snapshot.receipt, describeResult(result)).not.toBeNull()
    expect(await attemptResources(fixture.attemptId)).toEqual([])
    const files = await hostBytes(fixture)
    expect(leakStatus([...files, ...visibleBytes(result)])).toBe("clean")
    await measure(scenario, Date.now() - started, snapshot)
    return { result, snapshot, files, route: server.route }
  }

  it("refuses an unconfirmed binding after the gateway started: not contacted, all removed", async () => {
    const started = Date.now()
    const server = await upstream([])
    const fixture = await fixtureFor(server.port)
    const result = await executeTaskWorldPiLivePod(
      livePodContext(fixture, server.dial),
      fixture.request,
      { ...options, confirmBinding: () => false },
    )
    expect(result).toEqual({
      kind: "unavailable",
      code: "INPUT_BINDING_MISMATCH",
      retryable: false,
    })
    const snapshot = await journalOf(fixture)
    expect(snapshot.journal.gatewayStartIntent).not.toBeNull()
    expect(snapshot.journal.precreate).toMatchObject({
      status: "binding_unconfirmed",
      binding_check: "caller_rejected",
    })
    expect(snapshot.receipt?.termination_reason).toBe("interrupted_before_start")
    expect(snapshot.cleanup).toBe("removed")
    expect(taskWorldPiLiveAttemptOutcome(snapshot.journal)).toMatchObject({
      provider_contact: { state: "not_contacted" },
      model_completion: { state: "not_reached" },
      workspace_quota: { state: "within_limit" },
      collection: { state: "accepted" },
    })
    expect(server.calls).toHaveLength(0)
    expect(await attemptResources(fixture.attemptId)).toEqual([])
    // The same request is answered from the journal: never a second gateway.
    expect(
      await executeTaskWorldPiLivePod(
        livePodContext(fixture, server.dial),
        fixture.request,
        options,
      ),
    ).toMatchObject({ kind: "recorded", cleanup: "removed" })
    await measure("binding_refused", Date.now() - started, snapshot)
  }, 600_000)

  it("withholds a response that carries the key: digest only, never delivered", async () => {
    const { snapshot, route } = await runScenario("withheld", [
      { status: 200, body: finalStream(`echo ${SYNTHETIC_KEY}`) },
    ])
    expect(taskWorldPiLiveAttemptOutcome(snapshot.journal), route).toMatchObject({
      provider_contact: { state: "http_response_received", status: 200 },
      model_completion: { state: "incomplete", reason: "credential_withheld" },
      q5: { state: "credential_withheld" },
    })
    expect(snapshot.journal.exchange?.slots[0]?.response_side.state).toBe("withheld")
    expect(snapshot.cleanup).toBe("removed")
  }, 600_000)

  it("keeps an HTTP 4xx as a received response with the model incomplete", async () => {
    const { snapshot, route } = await runScenario("http_4xx", [
      { status: 429, body: '{"error":{"message":"rate limited"}}' },
    ])
    expect(taskWorldPiLiveAttemptOutcome(snapshot.journal), route).toMatchObject({
      provider_contact: { state: "http_response_received", status: 429 },
      model_completion: { state: "incomplete", reason: "http_status" },
      q5: { state: "clean" },
    })
  }, 600_000)

  const quoted = `PROVIDER_ERROR_CANARY ${SYNTHETIC_KEY.slice(0, 20)}`
  it.each([
    ["401", 401, `{"error":{"message":"${quoted}"}}`],
    ["403", 403, `{"error":{"message":"PROVIDER_ERROR_CANARY *****${SYNTHETIC_KEY.slice(-8)}"}}`],
    ["429", 429, `PROVIDER_ERROR_CANARY ${SYNTHETIC_KEY.slice(0, 8)}*****`],
    ["500", 500, quoted],
    ["503", 503, ""],
    ["an error inside a 200 answer", 200, `data: {"error":{"message":"${quoted}"}}\n\n`],
  ])(
    "keeps no text of the provider for %s",
    async (name, status, body) => {
      const { result, snapshot, files, route } = await runScenario(`error_text_${name}`, [
        { status, body },
      ])
      expect(snapshot.journal.ledger?.provider_contact, route).toMatchObject({
        state: "http_response_received",
        status,
      })
      expect(snapshot.journal.exchange?.slots[0]).toMatchObject({
        request_side: { state: "recorded" },
        response_side: { state: "missing" },
      })
      expect(files.length).toBeGreaterThan(20)
      const kept = [...files, ...visibleBytes(result)].map((bytes) =>
        Buffer.from(bytes).toString("latin1"),
      )
      // The candidate's real Pi output is among the files, and it reports the gateway's fixed refusal.
      const layers = kept.flatMap((text) => decodedLayers(text))
      expect(layers.some((layer) => layer.includes("provider exchange incomplete"))).toBe(true)
      for (const marker of [
        "PROVIDER_ERROR_CANARY",
        SYNTHETIC_KEY.slice(0, 20),
        SYNTHETIC_KEY.slice(-8),
      ])
        expect(layers.filter((layer) => layer.includes(marker))).toEqual([])
    },
    600_000,
  )

  it("keeps an upstream drop after the forward intent as contact unknown", async () => {
    const { snapshot, route } = await runScenario("contact_unknown", ["drop"])
    expect(taskWorldPiLiveAttemptOutcome(snapshot.journal), route).toMatchObject({
      provider_contact: { state: "contact_unknown_after_forward", request: 1 },
      model_completion: { state: "incomplete", reason: "contact_unknown_after_forward" },
    })
    expect(snapshot.journal.exchange?.slots[0]?.response_side.state).toBe("missing")
  }, 600_000)

  it("judges a runtime quota breach apart from the provider outcome", async () => {
    const { snapshot, route } = await runScenario("runtime_quota", [
      {
        status: 200,
        body: toolCallStream("bash", {
          command: "dd if=/dev/zero of=/work/big bs=1048576 count=140 2>/dev/null; true",
        }),
      },
      { status: 200, body: finalStream("done") },
    ])
    expect(taskWorldPiLiveAttemptOutcome(snapshot.journal), route).toMatchObject({
      provider_contact: { state: "http_response_received", status: 200 },
      model_completion: { state: "complete" },
      workspace_quota: { state: "workspace_quota_exceeded" },
    })
  }, 600_000)

  it("refuses to collect a symlink or a .GIT alias and keeps no patch", async () => {
    const { snapshot, route } = await runScenario("collection_refused", [
      {
        status: 200,
        body: toolCallStream("bash", {
          command: "ln -s /etc/passwd /work/link && mkdir /work/.GIT && echo x > /work/.GIT/config",
        }),
      },
      { status: 200, body: finalStream("done") },
    ])
    const collected = snapshot.journal.collected
    expect(collected?.status, route).toBe("refused")
    if (collected?.status !== "refused") return
    expect(collected.refusals.map((refusal) => refusal.code)).toEqual(
      expect.arrayContaining(["symlink", "git_alias"]),
    )
    const destination = join(
      snapshot.reservation.request.workspace.canonical_path,
      "..",
      "collected",
    )
    await expect(stat(destination)).rejects.toThrow()
  }, 600_000)

  it("recovers an owner killed after the forward intent: contact unknown, every role removed", async () => {
    const started = Date.now()
    let worker: ChildProcess | undefined
    let forwarded: (() => void) | undefined
    const reached = new Promise<void>((resolve) => {
      forwarded = resolve
    })
    const server = await upstream(["hold"], async () => forwarded?.())
    const fixture = await fixtureFor(server.port)
    const requestPath = join(fixture.root, "request.json")
    await writeFile(requestPath, canonicalJson(fixture.request))
    worker = fork(
      new URL("./task-world-pi-live-pod-worker.ts", import.meta.url),
      [
        fixture.projectRoot,
        fixture.workspaceRoot,
        requestPath,
        server.dial.host,
        String(server.dial.port),
      ],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
    )
    workers.add(worker)
    const finished = new Promise<never>((_resolve, reject) =>
      worker?.on("message", (message) =>
        reject(
          new Error(
            `worker finished before the forward: ${canonicalJson(message)}; ${server.route}`,
          ),
        ),
      ),
    )
    worker.send({ key: SYNTHETIC_KEY, ca: authority.certPem })
    await Promise.race([reached, finished])
    const exited = new Promise((resolve) => worker?.once("exit", resolve))
    worker.kill("SIGKILL")
    await exited
    const recovered = await recoverTaskWorldPiLivePod(
      livePodContext(fixture, server.dial),
      fixture.attemptId,
    )
    expect(recovered, canonicalJson(recovered)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start" },
      cleanup: "removed",
    })
    const snapshot = await journalOf(fixture)
    expect(taskWorldPiLiveAttemptOutcome(snapshot.journal), server.route).toMatchObject({
      provider_contact: { state: "contact_unknown_after_forward", request: 1, reason: "unsettled" },
      model_completion: { state: "incomplete" },
      collection: { state: "lost" },
    })
    expect(snapshot.journal.collected).toMatchObject({
      status: "lost",
      reason: "holder_not_usable_in_this_process",
    })
    expect(server.calls).toHaveLength(1)
    expect(await attemptResources(fixture.attemptId)).toEqual([])
    expect(leakStatus([...(await hostBytes(fixture)), Buffer.from(canonicalJson(recovered))])).toBe(
      "clean",
    )
    // A second recovery answers from the journal and never reaches the provider again.
    expect(
      await recoverTaskWorldPiLivePod(livePodContext(fixture, server.dial), fixture.attemptId),
    ).toMatchObject({ kind: "recorded", cleanup: "removed" })
    expect(server.calls).toHaveLength(1)
    await measure("owner_killed_recovered", Date.now() - started, snapshot)
  }, 600_000)

  /** A live pod owner in a worker process, its journal directory, and its reported result. */
  async function ownerWorker(fixture: LivePodFixture, upstream: UpstreamDial) {
    const requestPath = join(fixture.root, "request.json")
    await writeFile(requestPath, canonicalJson(fixture.request))
    const worker = fork(
      new URL("./task-world-pi-live-pod-worker.ts", import.meta.url),
      [
        fixture.projectRoot,
        fixture.workspaceRoot,
        requestPath,
        upstream.host,
        String(upstream.port),
      ],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
    )
    workers.add(worker)
    const finished = new Promise<unknown>((resolve) => worker.once("message", resolve))
    worker.send({ key: SYNTHETIC_KEY, ca: authority.certPem })
    const kill = async () => {
      const exited = new Promise((resolve) => worker.once("exit", resolve))
      worker.kill("SIGKILL")
      await exited
    }
    return { finished, kill }
  }

  async function journalFile(fixture: LivePodFixture, artifact: string): Promise<void> {
    const path = join(fixture.projectRoot, ".goppi/docker-attempts", fixture.attemptId, artifact)
    for (let index = 0; index < 60_000; index += 1) {
      if (
        await stat(path).then(
          () => true,
          () => false,
        )
      )
        return
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    throw new Error(`${artifact} never written`)
  }

  /** What every pre-forward stop must leave: not contacted, nothing kept, nothing left. */
  async function expectNeverContacted(
    fixture: LivePodFixture,
    calls: number,
  ): Promise<Awaited<ReturnType<typeof journalOf>>> {
    const snapshot = await journalOf(fixture)
    expect(taskWorldPiLiveAttemptOutcome(snapshot.journal)).toMatchObject({
      provider_contact: { state: "not_contacted" },
      model_completion: { state: "not_reached" },
      q5: { state: "not_run" },
    })
    expect(snapshot.journal.socketVolumeRemoved?.state).toBe("removed")
    expect(snapshot.cleanup).toBe("removed")
    expect(calls).toBe(0)
    expect(await attemptResources(fixture.attemptId)).toEqual([])
    expect(leakStatus(await hostBytes(fixture))).toBe("clean")
    return snapshot
  }

  it.each([
    ["07-gateway-created.json", "a keyed gateway created and never started"],
    ["09-gateway-start-intended.json", "the gateway start intent"],
  ])(
    "recovers an owner killed at %s (%s): not contacted, every role removed",
    async (artifact) => {
      const server = await upstream([])
      const fixture = await fixtureFor(server.port)
      const owner = await ownerWorker(fixture, server.dial)
      await Promise.race([
        journalFile(fixture, artifact),
        owner.finished.then((message) => {
          throw new Error(`owner finished first: ${canonicalJson(message)}`)
        }),
      ])
      await owner.kill()
      const recovered = await recoverTaskWorldPiLivePod(
        livePodContext(fixture, server.dial),
        fixture.attemptId,
      )
      expect(recovered, canonicalJson(recovered)).toMatchObject({
        kind: "recovered",
        cleanup: "removed",
      })
      await expectNeverContacted(fixture, server.calls.length)
    },
    600_000,
  )

  it("concludes an owner aborted just after the gateway start intent as not contacted", async () => {
    const server = await upstream([])
    const fixture = await fixtureFor(server.port)
    const controller = new AbortController()
    const watched = journalFile(fixture, "09-gateway-start-intended.json").then(() =>
      controller.abort(),
    )
    const result = await executeTaskWorldPiLivePod(
      livePodContext(fixture, server.dial),
      fixture.request,
      { ...options, signal: controller.signal },
    )
    await watched
    expect(result).toMatchObject({ kind: "unavailable", retryable: false })
    await expectNeverContacted(fixture, server.calls.length)
  }, 600_000)

  it.each(["current", "legacy"] as const)(
    "removes a real gateway after a timeout and one missing recovery from a %s journal",
    verifyLateGatewayRecovery,
    120_000,
  )

  async function verifyLateGatewayRecovery(version: "current" | "legacy") {
    const fixture = await fixtureFor(9)
    const context = livePodContext(fixture, { host: "127.0.0.1", port: 9 })
    const engineId = await docker(["info", "--format", "{{.ID}}"])
    const host = process.env["DOCKER_CONTEXT"] ? undefined : process.env["DOCKER_HOST"]
    const endpoint =
      host ?? (await docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]))
    if (!endpoint.startsWith("unix:///"))
      throw new Error("test requires a local Unix Docker socket")
    const socket = join(fixture.root, "engine.sock")
    const delayed = Promise.withResolvers<{ path: string; body: Buffer }>()
    let payload: Buffer | undefined
    let identityChecks = 0
    const engine = createServer((incoming, response) => {
      switch (incoming.url) {
        case "/_ping":
          response.end("OK")
          break
        case "/version":
          response.end(JSON.stringify({ ApiVersion: "1.44", MinAPIVersion: "1.44" }))
          break
        case "/v1.44/info":
          // Let the real relay and workspace setup use real timers. The second identity
          // check immediately precedes the held Engine create.
          if (++identityChecks === 2)
            vi.useFakeTimers({
              toFake: ["setTimeout", "clearTimeout"],
              shouldClearNativeTimers: true,
            })
          response.end(JSON.stringify({ ID: engineId }))
          break
        default: {
          const path = incoming.url
          if (incoming.method !== "POST" || !path?.startsWith("/v1.44/containers/create?name=")) {
            response.writeHead(404).end()
            break
          }
          const chunks: Buffer[] = []
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk))
          incoming.on("end", () => {
            payload = Buffer.concat(chunks)
            for (const chunk of chunks) chunk.fill(0)
            delayed.resolve({ path, body: payload })
          })
        }
      }
    })
    engine.listen(socket)
    closers.push(async () => {
      payload?.fill(0)
      engine.closeAllConnections()
      await new Promise<void>((resolve) => engine.close(() => resolve()))
    })
    await once(engine, "listening")
    const redirected = vi
      .spyOn(dockerCli, "readDockerContextEndpoint")
      .mockResolvedValue(`unix://${socket}`)
    let create: Awaited<typeof delayed.promise>
    try {
      const ownerContext =
        version === "legacy"
          ? {
              ...context,
              getStore: async () => interruptAfterGatewayCreate(await context.getStore(), true),
            }
          : context
      const owner = executeTaskWorldPiLivePod(ownerContext, fixture.request, options)
      create = await Promise.race([
        delayed.promise,
        owner.then(() => {
          throw new Error("owner did not submit a gateway create")
        }),
      ])
      expect(create.body.includes(SYNTHETIC_KEY)).toBe(true)
      vi.advanceTimersByTime(fixture.request.limits.docker_cli_timeout_ms)
      vi.useRealTimers()
      const run = await owner
      expect(run).toMatchObject(
        version === "legacy"
          ? { kind: "unavailable", code: "STORAGE_FAILED" }
          : { kind: "unavailable", detail: "DOCKER_ENGINE_TIMEOUT" },
      )
    } finally {
      vi.useRealTimers()
      redirected.mockRestore()
    }
    const before = await journalOf(fixture)
    expect(before.cleanup).toBe("pending")
    if (version === "legacy") {
      expect(before.receipt).toBeNull()
      expect(before.gatewayCreateUnconfirmed).toBeUndefined()
      expect(before.journal.gatewayCreated).toMatchObject({
        create_outcome: "outcome_unconfirmed",
        container_id: null,
      })
    }

    const originalKill = process.kill
    const ownerGone = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === process.pid && signal === 0)
        throw Object.assign(new Error("test owner exited"), { code: "ESRCH" })
      return originalKill(pid, signal)
    })
    try {
      const missing = await recoverTaskWorldPiLivePod(context, fixture.attemptId)
      expect(missing).toMatchObject({
        kind: "unavailable",
        detail: "GATEWAY_CREATE_CLEANUP_UNCONFIRMED",
      })
      expect((await journalOf(fixture)).gatewayRecoveryMissing).toBe(true)

      // Release exactly the held create to the bound real Engine. Discard the reply body.
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const forwarded = httpRequest(
          {
            socketPath: endpoint.slice("unix://".length),
            path: create.path,
            method: "POST",
            headers: { "Content-Type": "application/json", "Content-Length": create.body.length },
          },
          (response) => {
            response.resume()
            response.on("end", () => resolve(response.statusCode))
            response.on("error", () => reject(new Error("real Engine response failed")))
          },
        )
        forwarded.setTimeout(30_000, () => forwarded.destroy())
        forwarded.on("error", () => reject(new Error("real Engine create failed")))
        forwarded.end(create.body)
      }).finally(() => create.body.fill(0))
      expect(status).toBe(201)
      const gateway = (await journalOf(fixture)).reservation.names.gateway
      expect(await docker(["container", "inspect", "--format", "{{.State.Status}}", gateway])).toBe(
        "created",
      )

      expect(await recoverTaskWorldPiLivePod(context, fixture.attemptId)).toMatchObject({
        kind: "recovered",
        cleanup: "removed",
      })
      await expect(
        docker(["container", "inspect", "--format", "{{.State.Status}}", gateway]),
      ).rejects.toMatchObject({ stderr: expect.stringMatching(/No such (?:container|object)/iu) })
      expect(await recoverTaskWorldPiLivePod(context, fixture.attemptId)).toMatchObject({
        kind: "recorded",
        cleanup: "removed",
      })
      await expectNeverContacted(fixture, 0)
    } finally {
      ownerGone.mockRestore()
    }
  }

  it("records an unconfirmed gateway create, never touches a foreign same-name container, and recovers once it is gone", async () => {
    const server = await upstream([])
    const fixture = await fixtureFor(server.port)
    const store = await createDockerAttemptStore(fixture.projectRoot)
    const gateway = `${dockerContainerName(store.projectScopeId, fixture.attemptId)}-gateway`
    // A container the attempt does not own already holds the gateway's name.
    await docker(["create", "--name", gateway, fixture.request.gateway.image_repo_digest, "true"])
    try {
      const owner = await ownerWorker(fixture, server.dial)
      expect(await owner.finished).toMatchObject({
        finished: { kind: "unavailable", code: "RESOURCE_OWNERSHIP_MISMATCH", retryable: false },
      })
      await owner.kill()
      const before = await journalOf(fixture)
      expect(before.journal.gatewayCreated).toMatchObject({
        create_outcome: "outcome_unconfirmed",
        container_id: null,
      })
      expect(before.journal.gatewayStartIntent).toBeNull()
      expect(before.receipt).toBeNull()
      expect(await docker(["container", "inspect", gateway])).not.toContain(SYNTHETIC_KEY)
    } finally {
      await docker(["rm", "-f", gateway])
    }
    const recovered = await recoverTaskWorldPiLivePod(
      livePodContext(fixture, server.dial),
      fixture.attemptId,
    )
    expect(recovered, canonicalJson(recovered)).toMatchObject({
      kind: "recovered",
      cleanup: "removed",
    })
    await expectNeverContacted(fixture, server.calls.length)
  }, 600_000)
})
