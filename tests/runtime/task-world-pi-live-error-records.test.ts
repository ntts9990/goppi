import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { TASK_WORLD_LIVE_ATTEMPT_ABSENT } from "../../src/application/task-world/execution-attempt-live.js"
import {
  taskWorldLiveRecoveryReport,
  taskWorldLiveRunReport,
} from "../../src/application/task-world/execution-run-live-report.js"
import {
  describeTaskWorldTaskResult,
  readTaskWorldTaskPrivateResult,
} from "../../src/application/task-world/task-result.js"
import { readTaskWorldTaskSnapshot } from "../../src/application/task-world/task-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { TASK_WORLD_PI_GATEWAY_PROVIDER_ID } from "../../src/contracts/pi-provider.js"
import {
  type TaskWorldLiveAttempt,
  taskWorldLiveProviderError,
} from "../../src/contracts/task-world-live-attempt.js"
import { CapturedStream } from "../../src/runtime/captured-stream.js"
import {
  taskWorldPiLiveGatewayInput,
  taskWorldPiLiveProgramDigest,
  validateTaskWorldPiDockerRequestV6,
} from "../../src/runtime/docker-pi-live-contracts.js"
import {
  sealTaskWorldPiLiveExchangeRecord,
  sealTaskWorldPiLiveLedgerRecord,
  taskWorldPiLiveAttemptOutcome,
} from "../../src/runtime/docker-pi-live-journal.js"
import { recoverTaskWorldPiLivePod } from "../../src/runtime/docker-pi-live-pod-owner.js"
import {
  createDockerAttemptStore,
  openDockerAttemptReader,
  parseTaskWorldPiExchangeManifest,
} from "../../src/runtime/docker-store.js"
import {
  sealTaskWorldPiCandidateOutput,
  serializeTaskWorldPiCandidateOutput,
  taskWorldPiStdoutArrivals,
} from "../../src/runtime/task-world-pi-candidate-output.js"
import { taskWorldPiConnectRelayTestProfileSource } from "../../src/runtime/task-world-pi-connect-relay.js"
import { TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES } from "../../src/runtime/task-world-pi-exchange-v2.js"
import { taskWorldPiLiveLabels } from "../../src/runtime/task-world-pi-live-attempt.js"
import {
  taskWorldPiLiveLedgerWithoutErrorAnswers,
  taskWorldPiLiveSlotsWithoutErrorAnswers,
} from "../../src/runtime/task-world-pi-live-error-answer.js"
import { taskWorldPiLiveGatewayTestProfileSource } from "../../src/runtime/task-world-pi-live-gateway.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { EXAMPLE_ENDPOINT, EXAMPLE_MODEL, syntheticPiModel } from "../support/provider-selection.js"
import { decodedLayers, FAKE_PROVIDER_KEY } from "../support/provider-text-scan.js"
import { syntheticTaskResult } from "../task-world/task-result-fixture.js"
import { fakeLiveRecoveryDocker } from "./fake-live-recovery-docker.js"
import {
  authority,
  chatRequest,
  freePort,
  gatewayRoot,
  piRequest,
  sseBody,
  startGateway,
  startProgram,
  startUpstream,
  TOOLS,
} from "./task-world-pi-live-harness.js"
import {
  TASK_WORLD_PI_LIVE_FIXTURE_TASK_ID,
  taskWorldPiLiveRequest,
} from "./task-world-pi-live-request-fixture.js"

// Issue 645: what `goppi task run` keeps of a provider's error. The gateway program, both
// collectors, the owner's conclusion and the attempt store are the product's; only the containers
// are host processes. The provider is a loopback TLS server and the key is synthetic.

vi.mock("../../src/application/task-world/task-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/application/task-world/task-service.js")>()),
  readTaskWorldTaskSnapshot: vi.fn(),
}))

const KEY = FAKE_PROVIDER_KEY
const CANARY = "PROVIDER_ERROR_CANARY"
const REQUEST_ID = "req-canary-Zq7Wv5"
const MARKERS = [
  KEY.slice(0, 20),
  KEY.slice(0, 8),
  KEY.slice(9, 15),
  KEY.slice(-8),
  CANARY,
  REQUEST_ID,
]
/** Every form in which a provider can quote the key without all of it, and the request itself. */
const quotedForms = (request: string) =>
  [
    `masked ${KEY.slice(0, 8)}*****${KEY.slice(-4)}`,
    `first 20 ${KEY.slice(0, 20)}`,
    `last 8 *****${KEY.slice(-8)}`,
    `cannot read ${request}`,
  ].join("; ")
const errorBody = (message: string) =>
  JSON.stringify({ error: { message: `${CANARY} ${message}`, type: `${CANARY}_type`, code: null } })

const IMAGE_ID = `sha256:${"a".repeat(64)}`
const ENGINE = "engine-test"
const ID = (fill: string) => fill.repeat(64)
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Answer = (response: ServerResponse, request: string, incoming: IncomingMessage) => void
const answer =
  (status: number, body: string | Buffer): Answer =>
  (response) =>
    response
      .writeHead(status, { "content-type": "application/json", "x-request-id": REQUEST_ID })
      .end(body)

function markersIn(text: string): readonly string[] {
  const layers = decodedLayers(text)
  return MARKERS.filter((marker) => layers.some((layer) => layer.includes(marker)))
}

async function startPod(handler: Answer) {
  const upstream = await startUpstream((request, response, body) =>
    handler(response, body.toString("utf8"), request),
  )
  cleanups.push(() => upstream.close())
  const relayPort = await freePort()
  const relay = await startProgram(
    taskWorldPiConnectRelayTestProfileSource(
      {
        endpoint: EXAMPLE_ENDPOINT,
        listenPort: relayPort,
        headerTimeoutMs: 10_000,
        idleTimeoutMs: 10_000,
      },
      { host: "127.0.0.1", port: upstream.port },
    ),
    { env: {}, ready: "goppi-relay-ready\n" },
  )
  cleanups.push(() => relay.stop())
  const root = await gatewayRoot()
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const request = taskWorldPiLiveRequest({ attemptId: `pi-${randomBytes(16).toString("hex")}` })
  const source = taskWorldPiLiveGatewayTestProfileSource(
    { ...taskWorldPiLiveGatewayInput(request), relay: { host: "127.0.0.1", port: relayPort } },
    authority.certPem,
  )
  const gateway = await startGateway(source, root, { EXAMPLE_PROVIDER_API_KEY: KEY })
  cleanups.push(() => gateway.stop())
  return { root, request, source, gateway, upstream }
}

type Pod = Awaited<ReturnType<typeof startPod>>

/** Journals the pod as an owner that died after the gateway start, then recovers it. */
async function conclude(
  pod: Pod,
  options: Readonly<{ ledgerOfOldVersion?: boolean; exchangeOfOldVersion?: boolean }> = {},
) {
  await pod.gateway.stop()
  const directory = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-645-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const projectRoot = join(directory, "project")
  await mkdir(projectRoot, { mode: 0o700 })
  const store = await createDockerAttemptStore(projectRoot)
  const { request } = pod
  const attemptId = request.attempt_id
  const validated = validateTaskWorldPiDockerRequestV6(request)
  if (!validated.ok) throw new Error("fixture invalid")
  const reserved = await store.reserveTaskWorldPiLive(
    {
      attempt_id: attemptId,
      request_digest: validated.requestDigest,
      project_scope_id: store.projectScopeId,
      request: validated.request,
      candidate_image: {
        repo_digest: request.candidate.image_repo_digest,
        image_id: IMAGE_ID,
        platform: "linux",
        architecture: "arm64",
      },
      gateway_image: { repo_digest: request.gateway.image_repo_digest, image_id: IMAGE_ID },
    },
    { context_name: "desktop-linux", engine_id: ENGINE },
    async () => true,
  )
  if (reserved.kind !== "reserved") throw new Error(`not reserved: ${reserved.kind}`)
  const { reservation } = reserved
  const prefix = "goppi.task_world_pi_live"
  const records = [
    [
      "networks",
      {
        schema: `${prefix}_networks_created.v1`,
        internal_network_id: ID("2"),
        egress_network_id: ID("3"),
      },
    ],
    [
      "relayCreated",
      {
        schema: `${prefix}_relay_created.v1`,
        container_id: ID("1"),
        program_source: "test_profile",
        source_digest: request.relay.source_digest,
      },
    ],
    ["relayStarted", { schema: `${prefix}_relay_started.v1`, container_id: ID("1") }],
    ["socketVolume", { schema: `${prefix}_socket_volume_created.v1` }],
    ["workspaceCreated", { schema: `${prefix}_workspace_created.v1`, holder_id: ID("4") }],
    [
      "workspaceSeeded",
      {
        schema: `${prefix}_workspace_seeded.v1`,
        status: "seeded",
        usage: { pages: 1, entries: 2 },
      },
    ],
    [
      "gatewayCreated",
      {
        schema: `${prefix}_gateway_created.v1`,
        create_outcome: "created",
        container_id: ID("5"),
      },
    ],
    [
      "gatewayChecked",
      {
        schema: `${prefix}_gateway_checked.v1`,
        container_id: ID("5"),
        program_source: "test_profile",
        source_digest: taskWorldPiLiveProgramDigest("gateway", pod.source),
      },
    ],
    [
      "gatewayStartIntent",
      {
        schema: `${prefix}_gateway_start_intended.v1`,
        owner_instance_id: reservation.owner.instance_id,
      },
    ],
  ] as const
  for (const [key, value] of records)
    await store.persistTaskWorldPiLiveRecord(attemptId, key, value)

  const executable = await fakeLiveRecoveryDocker(directory, {
    root: pod.root,
    engineId: ENGINE,
    volume: reservation.names.socket_volume,
    imageId: IMAGE_ID,
    socketLabels: taskWorldPiLiveLabels(reservation, "socket"),
  })
  const originalKill = process.kill
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === store.owner.pid && signal === 0)
      throw Object.assign(new Error("owner process is gone"), { code: "ESRCH" })
    return originalKill(pid, signal)
  })
  const rawLedger = await readFile(join(pod.root, "requests.ndjson"), "utf8")
  // A version before this one stopped after it sealed 46 with the gateway's own text.
  const oldLedger = sealTaskWorldPiLiveLedgerRecord(reservation, {
    status: "collected",
    text: rawLedger,
  })
  const oldSlots = new Map(
    (await readdir(pod.root))
      .filter((name) => name.endsWith(".slot"))
      .map((name) => [name, readFileSync(join(pod.root, name))] as const),
  )
  const oldExchange = () =>
    sealTaskWorldPiLiveExchangeRecord(reservation, oldLedger, {
      status: "collected",
      slots: parseTaskWorldPiExchangeManifest(
        canonicalJson({
          slots: [...oldSlots]
            .sort(([left], [right]) => (left < right ? -1 : 1))
            .map(([name, bytes]) => ({ name, bytes_base64: bytes.toString("base64") })),
        }),
      ),
    })
  const owned: typeof store = {
    ...store,
    persistTaskWorldPiLiveRecord: (id, key, value) =>
      store.persistTaskWorldPiLiveRecord(
        id,
        key,
        key === "ledger" && options.ledgerOfOldVersion === true
          ? oldLedger
          : key === "exchange" && options.exchangeOfOldVersion === true
            ? oldExchange()
            : value,
      ),
  }
  const recovery = await recoverTaskWorldPiLivePod(
    { getStore: async () => owned, executable, roots: { projectRoot } },
    attemptId,
  )
  expect(recovery).toMatchObject({ kind: "recovered" })
  const snapshot = await store.inspectTaskWorldPiLive(attemptId)
  const journal = snapshot?.journal
  if (!journal?.ledger || !journal.exchange) throw new Error("the conclusion is not recorded")
  return {
    projectRoot,
    attemptId,
    recovery,
    rawLedger,
    ledger: journal.ledger,
    exchange: journal.exchange,
    live: {
      ...(taskWorldPiLiveAttemptOutcome(journal) as TaskWorldLiveAttempt),
      evidence: "test_profile_not_live_evidence" as const,
    },
    volumeRemoved: journal.socketVolumeRemoved?.state,
  }
}

type Concluded = Awaited<ReturnType<typeof conclude>>

async function run(handler: Answer, requests: readonly unknown[] = [chatRequest()]) {
  const pod = await startPod(handler)
  const pi = []
  for (const request of requests) pi.push(await piRequest(pod.root, request))
  const slots = new Map<string, Buffer>()
  for (const name of await readdir(pod.root))
    if (name.endsWith(".slot")) slots.set(name, await readFile(join(pod.root, name)))
  return { ...(await conclude(pod)), pi, slots, calls: pod.upstream.calls }
}

/** Each file of the project with a part of the key or of the provider's text, base64 decoded. */
async function filesWithMarkers(projectRoot: string) {
  const entries = await readdir(projectRoot, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile())
  const found: string[] = []
  for (const file of files) {
    const markers = markersIn(await readFile(join(file.parentPath, file.name), "latin1"))
    if (markers.length > 0) found.push(`${file.name}: ${markers.join(", ")}`)
  }
  return { scanned: files.length, found: found.sort() }
}

/** `task run`, `task recover`, `task result --human` and `task result --private` of the attempt. */
async function screens(outcome: Concluded) {
  const { live, attemptId } = outcome
  const attempt = {
    ...TASK_WORLD_LIVE_ATTEMPT_ABSENT,
    gate: "attempt_recorded",
    attempt_id: attemptId,
    grant_consumption: "consumed",
    policy_attempt: "consumed",
    outcome: "completed",
    exit_code: 1,
    cleanup: "removed",
    agent_execution: "pi_process_receipt_only",
    live,
  } as const
  const base = {
    task_id: TASK_WORLD_PI_LIVE_FIXTURE_TASK_ID,
    attempt_id: attemptId,
    grant_consumption: "consumed",
    executor_code: null,
    refusal: null,
    attempt,
  } as const
  const runText = JSON.stringify(
    taskWorldLiveRunReport({ ...base, dispatch: "handed_to_owner" } as never, null),
  )
  const recoverText = JSON.stringify(
    taskWorldLiveRecoveryReport({ ...base, recovery: "recovered" } as never, null),
  )
  const publicFixture = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
    attempt_id: attemptId,
    reason_code: "verifier_reject",
  })
  const evidence = await (await openDockerAttemptReader(outcome.projectRoot)).inspectPiLiveEvidence(
    attemptId,
  )
  vi.mocked(readTaskWorldTaskSnapshot).mockResolvedValue({
    view: publicFixture.view,
    execution: {
      gate: publicFixture.view.execution_gate,
      attempt_id: attemptId,
      evaluation_attempt_id: publicFixture.attempt.evaluation_attempt_id,
      provider: "openai_compatible",
      exit_code: publicFixture.attempt.exit_code,
      cleanup: publicFixture.attempt.cleanup,
      binding_check: publicFixture.attempt.binding_check,
      delta: publicFixture.attempt.delta,
      ledger: publicFixture.attempt.ledger,
      evaluation_reason: publicFixture.attempt.reason_code,
      live,
    },
    dockerRead: { evidence },
    journal: null,
  } as never)
  const result = await readTaskWorldTaskPrivateResult(outcome.projectRoot, "task")
  if (result === null) throw new Error("the mocked task view is present")
  return {
    private: result,
    humanText: describeTaskWorldTaskResult(result.result, "/project"),
    runText,
    recoverText,
  }
}

async function expectNoProviderText(outcome: Concluded) {
  const files = await filesWithMarkers(outcome.projectRoot)
  expect(files.found).toEqual([])
  expect(files.scanned).toBeGreaterThan(15)
  const shown = await screens(outcome)
  expect(markersIn(JSON.stringify(shown))).toEqual([])
  return shown
}

const KINDS = {
  401: "authentication",
  403: "authentication",
  429: "rate_limited",
  500: "provider_failure",
  503: "provider_failure",
} as const

describe("the records of a task run whose provider answered with an error", () => {
  it.each(Object.entries(KINDS).map(([status, kind]) => [Number(status), kind] as const))(
    "keeps the status %i and its kind, and no text of the provider",
    async (status, kind) => {
      const outcome = await run((response, request, incoming) =>
        answer(status, errorBody(quotedForms(request)))(response, request, incoming),
      )
      expect(outcome.calls).toHaveLength(1)
      // The control: the gateway left the text in its volume, and the scan finds it there.
      const left = [...outcome.slots].map(([, bytes]) => bytes.toString("utf8")).join("\n")
      expect(markersIn(left)).toEqual(MARKERS.filter((marker) => marker !== REQUEST_ID))
      expect(outcome.volumeRemoved).toBe("removed")
      expect(outcome.ledger.status).toBe("collected")
      expect(outcome.exchange).toMatchObject({
        status: "collected",
        slots: [
          {
            request: 1,
            request_side: { state: "recorded" },
            response_side: { state: "missing" },
          },
        ],
      })
      expect(outcome.live).toMatchObject({
        provider_contact: { state: "http_response_received", status },
        model_completion: { state: "incomplete", reason: "http_status" },
        q5: { state: "clean" },
      })
      expect(taskWorldLiveProviderError(outcome.live)).toEqual({ kind, status_code: status })
      const shown = await expectNoProviderText(outcome)
      for (const text of [shown.humanText, shown.runText, shown.recoverText])
        expect(text).toContain(`(${kind}, status code ${status})`)
    },
    60_000,
  )

  const started = sseBody("partial").split("\n\n")[0]
  it.each([
    [
      "an error event after a good start",
      `${started}\n\ndata: ${errorBody(KEY.slice(0, 20))}\n\ndata: [DONE]\n\n`,
      "malformed_stream",
    ],
    ["an error object as JSON", errorBody(KEY.slice(-8)), "missing_terminal_event"],
    [
      "an error in the finish reason",
      sseBody("text", `${CANARY}:${KEY.slice(0, 20)}`),
      "provider_finish_reason",
    ],
    ["an empty body", "", "missing_terminal_event"],
  ])(
    "treats %s in a 200 answer in the same way",
    async (_name, body, reason) => {
      const outcome = await run(answer(200, body))
      expect(outcome.exchange.slots[0]?.response_side).toEqual({ state: "missing" })
      expect(outcome.live.model_completion).toEqual({ state: "incomplete", reason })
      expect(taskWorldLiveProviderError(outcome.live)).toEqual({
        kind: "incomplete_response",
        status_code: null,
      })
      const shown = await expectNoProviderText(outcome)
      expect(shown.humanText).toContain("(incomplete_response, no status code)")
    },
    60_000,
  )

  it.each([
    ["a small body", "x"],
    ["an empty body", ""],
    ["an error text that looks like a successful answer", sseBody(`${CANARY} ${KEY.slice(0, 20)}`)],
  ])(
    "keeps no body for %s with status 429",
    async (_name, body) => {
      const outcome = await run(answer(429, body))
      expect(outcome.exchange.slots[0]?.response_side).toEqual({ state: "missing" })
      expect(outcome.ledger.text).toContain('"slot":"none"')
      expect(outcome.ledger.text).toContain('"body_sha256":null')
      await expectNoProviderText(outcome)
    },
    60_000,
  )

  it("names a failed connection when no status arrived", async () => {
    const outcome = await run((_response, _request, incoming) => incoming.socket.destroy())
    expect(outcome.live.provider_contact).toMatchObject({ state: "contact_unknown_after_forward" })
    expect(taskWorldLiveProviderError(outcome.live)).toEqual({
      kind: "connection_failed",
      status_code: null,
    })
    await expectNoProviderText(outcome)
  }, 60_000)

  it.each([
    ["at", 0],
    ["one byte over", 1],
  ])(
    "keeps no body %s the size limit of an exchange",
    async (_name, extra) => {
      const request = JSON.stringify(chatRequest())
      const size = TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES - Buffer.byteLength(request) + extra
      const text = `${CANARY} ${KEY.slice(0, 20)} `
      const outcome = await run(answer(500, text.padEnd(size, " ")))
      expect(outcome.exchange.slots[0]?.response_side).toEqual({ state: "missing" })
      expect(taskWorldLiveProviderError(outcome.live)?.kind).toBe("provider_failure")
      await expectNoProviderText(outcome)
    },
    60_000,
  )

  it("still withholds an answer that holds the complete key", async () => {
    const outcome = await run(answer(401, errorBody(KEY)))
    expect(outcome.exchange.slots[0]?.response_side).toMatchObject({
      state: "withheld",
      reason: "credential_detected",
    })
    expect(outcome.live.q5).toEqual({ state: "credential_withheld" })
    await expectNoProviderText(outcome)
  }, 60_000)
})

describe("the records that must not change", () => {
  it("keeps a successful answer byte for byte, also before an error", async () => {
    const good = sseBody("first turn")
    let calls = 0
    const outcome = await run(
      (response, request, incoming) => {
        calls += 1
        answer(calls === 1 ? 200 : 503, calls === 1 ? good : errorBody(KEY.slice(0, 20)))(
          response,
          request,
          incoming,
        )
      },
      [chatRequest("one"), chatRequest("two")],
    )
    expect(outcome.pi[0]?.body.toString("utf8")).toBe(good)
    const [first, second] = outcome.exchange.slots
    expect(first?.response_side).toMatchObject({
      state: "recorded",
      base64: Buffer.from(good).toString("base64"),
    })
    expect(second?.response_side).toEqual({ state: "missing" })
    const raw = outcome.rawLedger.split("\n")
    const sealed = outcome.ledger.text?.split("\n") ?? []
    const changed = raw.flatMap((line, index) => (line === sealed[index] ? [] : [line]))
    expect(sealed).toHaveLength(raw.length)
    expect(changed).toHaveLength(1)
    expect(JSON.parse(changed[0] ?? "")).toMatchObject({ request: 2, state: "response_settled" })
    await expectNoProviderText(outcome)

    const only = await run(answer(200, good))
    expect(only.ledger.text).toBe(only.rawLedger)
    expect(taskWorldLiveProviderError(only.live)).toBeNull()
  }, 60_000)

  it("reads the complete records of an earlier version as before", async () => {
    const body = errorBody(KEY.slice(0, 20))
    const pod = await startPod(answer(401, body))
    await piRequest(pod.root, chatRequest())
    const outcome = await conclude(pod, { ledgerOfOldVersion: true, exchangeOfOldVersion: true })
    expect(outcome.ledger.text).toBe(outcome.rawLedger)
    const base64 = Buffer.from(body).toString("base64")
    expect(outcome.exchange.slots[0]?.response_side).toMatchObject({ state: "recorded", base64 })
    const shown = await screens(outcome)
    expect(shown.private.private_trace.gateway_exchange).toMatchObject({
      state: "recorded",
      slots: [{ response_side: { state: "recorded", base64 } }],
    })
    expect(shown.humanText).toContain("(authentication, status code 401)")
    // The control of the file scan: it finds the text of an old record, in base64, in 47 only.
    expect((await filesWithMarkers(outcome.projectRoot)).found).toEqual([
      expect.stringContaining("47-gateway-exchange.json"),
    ])
  }, 60_000)

  it("reads a ledger that an earlier version sealed, and adds no error text to it", async () => {
    const pod = await startPod(answer(401, errorBody(KEY.slice(0, 20))))
    await piRequest(pod.root, chatRequest())
    const outcome = await conclude(pod, { ledgerOfOldVersion: true })
    expect(outcome.ledger.text).toBe(outcome.rawLedger)
    expect(outcome.ledger.text).toContain('"slot":"recorded"')
    expect(outcome.exchange).toMatchObject({
      status: "unavailable",
      reason: "collector_rejected",
      slots: [],
    })
    expect(outcome.volumeRemoved).toBe("retained_for_operator")
    expect(taskWorldLiveProviderError(outcome.live)?.kind).toBe("authentication")
    await expectNoProviderText(outcome)
  }, 60_000)
})

describe("a ledger that a stopped gateway cut short", () => {
  const line = (completion: string, finish: string) =>
    `{"request":1,"state":"response_settled","status":200,"body_state":"complete","body_bytes":4,"body_sha256":"sha256:${"a".repeat(64)}","scan":"clean","slot":"recorded","model_completion":"${completion}","completion_reason":null,"finish_reason":"${finish}`

  it("loses the provider's words from the cut line, and only from an error", () => {
    const failed = taskWorldPiLiveLedgerWithoutErrorAnswers(line("incomplete", CANARY))
    expect(failed).not.toContain(CANARY)
    expect(failed.endsWith('"body_bytes":4')).toBe(true)
    const complete = line("complete", "sto")
    expect(taskWorldPiLiveLedgerWithoutErrorAnswers(complete)).toBe(complete)
    expect(taskWorldPiLiveLedgerWithoutErrorAnswers("not json\n")).toBe("not json\n")
  })

  it("keeps no response that the ledger does not settle", async () => {
    const pod = await startPod(answer(401, errorBody("text")))
    await piRequest(pod.root, chatRequest())
    const raw = await readFile(join(pod.root, "requests.ndjson"), "utf8")
    await pod.gateway.stop()
    await writeFile(join(pod.root, "requests.ndjson"), raw.slice(0, raw.indexOf('"body_state"')))
    const outcome = await conclude(pod)
    expect(outcome.ledger.truncated).toBe(true)
    expect(outcome.exchange.slots[0]?.response_side).toEqual({ state: "missing" })
    await expectNoProviderText(outcome)
    expect(
      taskWorldPiLiveSlotsWithoutErrorAnswers(
        {} as never,
        { ...outcome.ledger, text: null },
        new Map(),
      ).size,
    ).toBe(0)
  }, 60_000)
})

describe("the output of the real Pi", () => {
  it.each([
    ["a 401 answer", 401, errorBody(KEY.slice(0, 20))],
    ["an error in a 200 answer", 200, `data: ${errorBody(KEY.slice(-8))}\n\n`],
  ])(
    "has no text of the provider for %s",
    async (_name, status, body) => {
      const pod = await startPod(answer(status, body))
      const bridge = http.createServer((request, response) => {
        const inner = http.request(
          {
            socketPath: join(pod.root, "proxy.sock"),
            method: request.method,
            path: request.url,
            headers: request.headers,
          },
          (reply) => {
            response.writeHead(reply.statusCode ?? 502, reply.headers)
            reply.pipe(response)
          },
        )
        inner.on("error", () => response.destroy())
        request.pipe(inner)
      })
      await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve))
      cleanups.push(async () => {
        bridge.closeAllConnections()
        await new Promise((resolve) => bridge.close(resolve))
      })
      const directory = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-645-pi-"))
      cleanups.push(() => rm(directory, { recursive: true, force: true }))
      await writeFile(
        join(directory, "models.json"),
        canonicalJson({
          providers: {
            [TASK_WORLD_PI_GATEWAY_PROVIDER_ID]: {
              api: "openai-completions",
              apiKey: "goppi-gateway-held",
              baseUrl: `http://127.0.0.1:${(bridge.address() as AddressInfo).port}/v1`,
              models: [syntheticPiModel(128)],
            },
          },
        }),
      )
      await writeFile(
        join(directory, "settings.json"),
        canonicalJson({ compaction: { enabled: false }, retry: { enabled: false, maxRetries: 0 } }),
      )
      // The candidate's own flags (`taskWorldPiCandidateArgv`).
      const flags =
        "--mode json -p --no-session --offline --no-context-files --no-approve --no-extensions --no-skills --no-prompt-templates --no-themes --no-mcp"
      const child = spawn(
        join(process.cwd(), "node_modules/.bin/pi"),
        [
          ...flags.split(" "),
          "--tools",
          TOOLS.join(","),
          "--model",
          `${TASK_WORLD_PI_GATEWAY_PROVIDER_ID}/${EXAMPLE_MODEL}`,
        ],
        {
          cwd: directory,
          env: { PATH: process.env["PATH"], HOME: directory, PI_CODING_AGENT_DIR: directory },
          stdio: ["pipe", "pipe", "pipe"],
        },
      )
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
      child.stdin.end("Say hello.")
      await new Promise((resolve) => child.once("close", resolve))
      const output = {
        stdout: CapturedStream.of(Buffer.concat(stdout)),
        stderr: CapturedStream.of(Buffer.concat(stderr)),
      }
      expect(pod.upstream.calls, Buffer.concat(stderr).toString("utf8")).toHaveLength(1)
      // Pi reports the gateway's fixed refusal, so the run did reach the error.
      expect(Buffer.concat(stdout).toString("utf8")).toContain("provider exchange incomplete")
      const record = serializeTaskWorldPiCandidateOutput(
        sealTaskWorldPiCandidateOutput(
          {
            attempt_id: pod.request.attempt_id,
            request_digest: `sha256:${"c".repeat(64)}`,
            request: { limits: { candidate: { output_bytes: 1024 * 1024 } } },
          },
          {
            containerId: ID("1"),
            output,
            index: taskWorldPiStdoutArrivals().index(),
            credentials: [KEY],
          },
        ),
      )
      expect(markersIn(record)).toEqual([])
      expect(decodedLayers(record).some((layer) => layer.includes("goppi_gateway"))).toBe(true)
      await expectNoProviderText(await conclude(pod))
    },
    60_000,
  )
})
