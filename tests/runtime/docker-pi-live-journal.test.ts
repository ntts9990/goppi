import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { sealDockerProcessReceipt } from "../../src/runtime/docker-contracts.js"
import {
  taskWorldPiLiveProgramDigest,
  taskWorldPiLiveRequestGatewaySource,
  taskWorldPiLiveRequestRelaySource,
  validateTaskWorldPiDockerRequestV6,
} from "../../src/runtime/docker-pi-live-contracts.js"
import {
  admitTaskWorldPiLiveRecord,
  type DockerPiLiveSnapshot,
  type DockerReservationV6,
  readTaskWorldPiLiveLedger,
  sealTaskWorldPiLiveExchangeRecord,
  sealTaskWorldPiLiveLedgerRecord,
  taskWorldPiLiveAttemptOutcome,
  taskWorldPiLiveSocketVolumeRetained,
} from "../../src/runtime/docker-pi-live-journal.js"
import {
  recoverTaskWorldPiLivePod,
  type TaskWorldPiLivePodContext,
} from "../../src/runtime/docker-pi-live-pod-owner.js"
import {
  createDockerAttemptStore,
  type DockerAttemptStore,
  openDockerAttemptReader,
  parseTaskWorldPiExchangeManifest,
} from "../../src/runtime/docker-store.js"
import {
  taskWorldPiExchangeV2RecordedSlot,
  taskWorldPiExchangeV2WithheldSlot,
} from "../../src/runtime/task-world-pi-exchange-v2.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { sealDockerProcessReceiptFixture } from "./docker-process-receipt-fixture.js"
import { taskWorldPiLiveRequest } from "./task-world-pi-live-request-fixture.js"
import { taskWorldPiRequest } from "./task-world-pi-request-fixture.js"

const roots = new Set<string>()
afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

const REQUEST = taskWorldPiLiveRequest()
const TASK = REQUEST.task_id
const ATTEMPT = REQUEST.attempt_id
const BINDING = { context_name: "desktop-linux", engine_id: "engine-test" }
const IMAGE_ID = `sha256:${"a".repeat(64)}`
const ID = (fill: string) => fill.repeat(64)

function line(state: string, fields: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    schema: "goppi.task_world_pi_live_ledger.v1",
    task_id: TASK,
    attempt_id: ATTEMPT,
    state,
    ...fields,
  })}\n`
}

function digest(bytes: string): string {
  return `sha256:${createHash("sha256").update(bytes, "utf8").digest("hex")}`
}

const settled = (request: number, overrides: Record<string, unknown> = {}) =>
  line("response_settled", {
    request,
    status: 200,
    body_state: "complete",
    body_bytes: 4,
    body_sha256: digest("body"),
    scan: "clean",
    slot: "recorded",
    model_completion: "complete",
    completion_reason: null,
    finish_reason: "stop",
    delivery: "provider_body",
    ...overrides,
  })

const forwarded = (request: number) =>
  line("admitted", { request }) +
  line("forward_intent", {
    request,
    received_sha256: digest("request"),
    request_sha256: digest("request"),
    request_bytes: 7,
  })

describe("live ledger reader (TR3-F2 contract)", () => {
  const read = (text: string) =>
    readTaskWorldPiLiveLedger(text, { taskId: TASK, attemptId: ATTEMPT })

  it("reads a gateway that never forwarded as not contacted", () => {
    const result = read(
      line("started") +
        line("admitted", { request: 1 }) +
        line("rejected_before_forward", { request: 1, reason: "request_policy" }),
    )
    expect(result.provider_contact).toEqual({ state: "not_contacted" })
    expect(result.model_completion).toEqual({ state: "not_reached" })
    expect(result.q5).toEqual({ state: "not_run" })
  })

  it("reads an unsettled forward intent as contact unknown after forward", () => {
    const result = read(line("started") + forwarded(1))
    expect(result.provider_contact).toEqual({
      state: "contact_unknown_after_forward",
      request: 1,
      reason: "unsettled",
    })
    expect(result.model_completion).toEqual({
      state: "incomplete",
      reason: "contact_unknown_after_forward",
    })
  })

  it("reads a retracted forward intent (exception) as not contacted", () => {
    const result = read(
      line("started") +
        forwarded(1) +
        line("rejected_before_forward", { request: 1, reason: "exception" }),
    )
    expect(result.provider_contact).toEqual({ state: "not_contacted" })
  })

  it("keeps HTTP receipt, model completion and Q5 apart", () => {
    const http4xx = read(
      line("started") +
        forwarded(1) +
        line("http_response_received", { request: 1, status: 429 }) +
        settled(1, {
          status: 429,
          model_completion: "incomplete",
          completion_reason: "http_status",
          finish_reason: null,
          delivery: "gateway_refusal",
        }),
    )
    expect(http4xx.provider_contact).toEqual({
      state: "http_response_received",
      request: 1,
      status: 429,
    })
    expect(http4xx.model_completion).toEqual({ state: "incomplete", reason: "http_status" })
    expect(http4xx.q5).toEqual({ state: "clean" })
    const withheld = read(
      line("started") +
        forwarded(1) +
        line("http_response_received", { request: 1, status: 200 }) +
        settled(1, {
          scan: "credential_detected",
          slot: "withheld",
          model_completion: "incomplete",
          completion_reason: "credential_withheld",
          finish_reason: null,
          delivery: "gateway_refusal",
        }),
    )
    expect(withheld.q5).toEqual({ state: "credential_withheld" })
    expect(withheld.model_completion).toEqual({
      state: "incomplete",
      reason: "credential_withheld",
    })
  })

  it("reads a received response without settlement as received, incomplete, Q5 unknown", () => {
    const result = read(
      line("started") + forwarded(1) + line("http_response_received", { request: 1, status: 200 }),
    )
    expect(result.provider_contact).toEqual({
      state: "http_response_received",
      request: 1,
      status: 200,
    })
    expect(result.model_completion).toEqual({ state: "incomplete", reason: "settlement_missing" })
    expect(result.q5).toEqual({ state: "unknown" })
  })

  it("lets a later uncertainty outweigh an earlier completed exchange", () => {
    const result = read(
      line("started") +
        forwarded(1) +
        line("http_response_received", { request: 1, status: 200 }) +
        settled(1) +
        forwarded(2) +
        line("contact_unknown_after_forward", { request: 2, reason: "timeout" }),
    )
    expect(result.provider_contact).toEqual({
      state: "contact_unknown_after_forward",
      request: 2,
      reason: "timeout",
    })
  })

  it("names the first refusal that ended the session, never a transient one", () => {
    const answered =
      line("started") +
      forwarded(1) +
      line("http_response_received", { request: 1, status: 200 }) +
      settled(1, { finish_reason: "tool_calls" })
    expect(read(answered).cut).toBeNull()
    // A refused concurrent request leaves the session going.
    expect(read(answered + line("rejected_concurrent_request")).cut).toBeNull()
    expect(read(answered + line("rejected_request_limit")).cut).toBe("request_limit_reached")
    expect(read(answered + line("rejected_after_deadline")).cut).toBe("deadline")
    // A request refused before forwarding ends it; the refusals after the halt follow from it.
    const refused =
      answered +
      line("admitted", { request: 2 }) +
      line("rejected_before_forward", { request: 2, reason: "request_bytes" }) +
      line("rejected_after_halt") +
      line("rejected_request_limit")
    expect(read(refused).cut).toBe("request_bytes")
    // The reader's dimensions still read the forwarded turns alone; the record judges the cut.
    expect(read(answered + line("rejected_request_limit")).model_completion).toEqual({
      state: "complete",
      finish_reason: "tool_calls",
    })
  })

  it("drops a cut-short last line and stays uncertain", () => {
    const text = line("started") + forwarded(1)
    const cut = `${text}${line("http_response_received", { request: 1, status: 200 }).slice(0, 20)}`
    const result = read(cut)
    expect(result.truncated).toBe(true)
    expect(result.provider_contact.state).toBe("contact_unknown_after_forward")
  })

  it.each([
    ["a foreign attempt", line("started").replace(ATTEMPT, `pi-${"0".repeat(32)}`)],
    [
      "a response before a forward",
      line("started") +
        line("admitted", { request: 1 }) +
        line("http_response_received", { request: 1, status: 200 }),
    ],
    ["a request out of order", line("started") + line("admitted", { request: 2 })],
    [
      "a non-exception rejection after a forward",
      line("started") +
        forwarded(1) +
        line("rejected_before_forward", { request: 1, reason: "request_policy" }),
    ],
  ])("refuses %s", (_name, text) => {
    expect(() => read(text)).toThrow("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
  })
})

describe("v6 journal in the attempt store", () => {
  async function store(): Promise<{ store: DockerAttemptStore; root: string }> {
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-tr3f2-journal-"))
    roots.add(root)
    await mkdir(join(root, "project"), { mode: 0o700 })
    return { store: await createDockerAttemptStore(join(root, "project")), root }
  }

  async function reserve(target: DockerAttemptStore): Promise<DockerReservationV6> {
    const validated = validateTaskWorldPiDockerRequestV6(REQUEST)
    if (!validated.ok) throw new Error("fixture invalid")
    const reserved = await target.reserveTaskWorldPiLive(
      {
        attempt_id: ATTEMPT,
        request_digest: validated.requestDigest,
        project_scope_id: target.projectScopeId,
        request: validated.request,
        candidate_image: {
          repo_digest: REQUEST.candidate.image_repo_digest,
          image_id: IMAGE_ID,
          platform: "linux",
          architecture: "arm64",
        },
        gateway_image: { repo_digest: REQUEST.gateway.image_repo_digest, image_id: IMAGE_ID },
      },
      BINDING,
      async () => true,
    )
    if (reserved.kind !== "reserved") throw new Error(`not reserved: ${reserved.kind}`)
    return reserved.reservation
  }

  function receipt(reservation: DockerReservationV6) {
    return sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: ATTEMPT,
      request_digest: reservation.request_digest,
      image_repo_digest: reservation.candidate_image.repo_digest,
      image_id: IMAGE_ID,
      platform: "linux",
      architecture: "arm64",
      container_id: null,
      termination_reason: "interrupted_before_start",
      exit_code: null,
      oom_killed: false,
      output_available: false,
      stdout_digest: null,
      stderr_digest: null,
      observed_started_at: null,
      observed_finished_at: "2026-11-18T00:00:00.000Z",
      duration_ms: null,
    })
  }

  it("is never read by the v1-v5 reader, and v6 never reads a v5 journal", async () => {
    const { store: target, root } = await store()
    await reserve(target)
    await expect(target.inspect(ATTEMPT)).rejects.toThrow("DOCKER_RESERVATION_INVALID")
    const snapshot = await target.inspectTaskWorldPiLive(ATTEMPT)
    expect(snapshot?.reservation.schema).toBe("goppi.docker_attempt_reservation.v6")
    expect(snapshot?.cleanup).toBe("pending")
    // A bound v1 envelope around the same bytes is not a v6 journal either.
    const path = join(root, "project/.goppi/docker-attempts", ATTEMPT, "00-reserved.json")
    const envelope = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    await writeFile(
      path,
      `${canonicalJson({ ...envelope, schema: "goppi.docker_attempt_reservation_bound.v1" })}\n`,
    )
    await expect(target.inspectTaskWorldPiLive(ATTEMPT)).rejects.toThrow(
      "DOCKER_RESERVATION_PROFILE_MISMATCH",
    )
    const v5 = taskWorldPiRequest()
    await expect(target.inspectTaskWorldPiLive(v5.attempt_id)).resolves.toBeNull()
  })

  it("pins the exact v6 live journal and its explicit absent records", async () => {
    const { store: target, root } = await store()
    const reservation = await reserve(target)
    const projectRoot = join(root, "project")
    const reader = await openDockerAttemptReader(projectRoot)

    const evidence = await reader.inspectPiLiveEvidence(ATTEMPT)
    expect(evidence.kind).toBe("present")
    if (evidence.kind !== "present") throw new Error("v6 evidence should be present")
    expect(evidence.value.reservation).toEqual(reservation)
    expect(evidence.value.ownerScopeVerified).toBe(true)
    expect(evidence.value.journal.exchange).toBeNull()
    expect(evidence.artifacts.pi_candidate_output).toMatchObject({
      state: "absent",
      value: null,
      sha256: null,
    })
    expect(evidence.namespace_identity).toMatchObject({
      docker_attempts: { dev: expect.any(String), ino: expect.any(String) },
      attempt: { dev: expect.any(String), ino: expect.any(String) },
    })
    expect(evidence.record_digests).toContainEqual({
      path: `.goppi/docker-attempts/${ATTEMPT}/01-owner-pid-namespace.json`,
      state: "present",
      sha256: expect.any(String),
    })
    expect(evidence.record_digests).toContainEqual({
      path: `.goppi/docker-attempts/${ATTEMPT}/47-gateway-exchange.json`,
      state: "absent",
      sha256: null,
    })
    expect(evidence.record_digests).toContainEqual({
      path: `.goppi/docker-attempts/${ATTEMPT}/25-candidate-output.json`,
      state: "absent",
      sha256: null,
    })
  })

  it("leaves a readable v6 reservation read-only after a crash before owner-scope publication", async () => {
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-tr3f2-owner-scope-crash-"))
    roots.add(root)
    const projectRoot = join(root, "project")
    await mkdir(projectRoot, { mode: 0o700 })
    const target = await createDockerAttemptStore(projectRoot, {
      afterReservationPublishedBeforeOwnerScope: () => {
        throw new Error("injected owner-scope publication crash")
      },
    })

    await expect(reserve(target)).rejects.toThrow("injected owner-scope publication crash")
    const snapshot = await target.inspectTaskWorldPiLive(ATTEMPT)
    expect(snapshot).toMatchObject({ ownerScopeVerified: false, ownerPidNamespaceIdentity: null })
    await expect(
      readFile(join(projectRoot, ".goppi/docker-attempts", ATTEMPT, "01-owner-pid-namespace.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
    if (snapshot === null) throw new Error("v6 reservation snapshot missing")
    expect(
      await target.confirmTaskWorldPiLiveFirstMutation(ATTEMPT, snapshot.reservation, BINDING),
    ).toBe(false)
  })

  it("does not contact Docker when v6 owner scope changes after the recovery lock", async () => {
    const { store: target, root } = await store()
    await reserve(target)
    const projectRoot = join(root, "project")
    const journal = join(projectRoot, ".goppi/docker-attempts", ATTEMPT)
    const ownerScopePath = join(journal, "01-owner-pid-namespace.json")
    const dockerCalls = join(root, "docker-calls")
    const fakeDocker = join(root, "docker")
    await writeFile(fakeDocker, `#!/bin/sh\nprintf called >> '${dockerCalls}'\nexit 1\n`, {
      mode: 0o700,
    })
    const originalKill = process.kill
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === target.owner.pid && signal === 0)
        throw Object.assign(new Error("owner process is gone"), { code: "ESRCH" })
      return originalKill(pid, signal)
    })
    const guardedStore: DockerAttemptStore = {
      ...target,
      reserveRecovery: async (attemptId) => {
        const result = await target.reserveRecovery(attemptId)
        if (result === "reserved") await writeFile(ownerScopePath, "{broken\n", { mode: 0o600 })
        return result
      },
    }
    const context: TaskWorldPiLivePodContext = {
      getStore: async () => guardedStore,
      executable: fakeDocker,
      roots: { projectRoot },
    }

    try {
      await expect(recoverTaskWorldPiLivePod(context, ATTEMPT)).resolves.toEqual({
        kind: "unavailable",
        code: "OWNER_ALIVE",
        retryable: true,
      })
    } finally {
      kill.mockRestore()
    }
    await expect(readFile(dockerCalls)).rejects.toMatchObject({ code: "ENOENT" })
    const entries = await readdir(journal)
    expect(entries).toContain("recovery-00000000-reserved.json")
    expect(entries).not.toContain("recovery-00000000-released.json")
  })

  it("rechecks the v6 owner scope after the recovery lock before invoking Docker", async () => {
    const { store: target, root } = await store()
    await reserve(target)
    const projectRoot = join(root, "project")
    const journal = join(projectRoot, ".goppi/docker-attempts", ATTEMPT)
    const ownerScopePath = join(journal, "01-owner-pid-namespace.json")
    const dockerCalls = join(root, "docker-calls")
    const fakeDocker = join(root, "docker")
    await writeFile(fakeDocker, `#!/bin/sh\nprintf called >> '${dockerCalls}'\nexit 1\n`, {
      mode: 0o700,
    })
    const originalKill = process.kill
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === target.owner.pid && signal === 0)
        throw Object.assign(new Error("owner process is gone"), { code: "ESRCH" })
      return originalKill(pid, signal)
    })
    const guardedStore: DockerAttemptStore = {
      ...target,
      reserveRecovery: async (attemptId) => {
        const result = await target.reserveRecovery(attemptId)
        if (result === "reserved") await writeFile(ownerScopePath, "{broken\n", { mode: 0o600 })
        return result
      },
    }
    const context: TaskWorldPiLivePodContext = {
      getStore: async () => guardedStore,
      executable: fakeDocker,
      roots: { projectRoot },
    }

    try {
      await expect(recoverTaskWorldPiLivePod(context, ATTEMPT)).resolves.toEqual({
        kind: "unavailable",
        code: "OWNER_ALIVE",
        retryable: true,
      })
    } finally {
      kill.mockRestore()
    }
    await expect(readFile(dockerCalls)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rejects v1/v2 create metadata at the v6 terminal and receipt boundaries", async () => {
    const { store: target } = await store()
    const reservation = await reserve(target)
    const { content_digest: _digest, ...payload } = receipt(reservation)
    const v1OnlyReceipt = sealDockerProcessReceiptFixture({
      ...payload,
      container_id: ID("1"),
      container_create: { calls: 1, adopted: true },
    } as never)
    const snapshot = {
      reservation,
      daemonBinding: BINDING,
      reservationEnvelopeDigest: `sha256:${"a".repeat(64)}`,
      journal: {
        terminal: null,
        candidate: { container_id: ID("1") },
        startIntent: null,
      },
      receipt: null,
      cleanup: "pending",
    } as unknown as DockerPiLiveSnapshot

    // No receipt carries create metadata, so the terminal's receipt check refuses it first.
    expect(() => admitTaskWorldPiLiveRecord(snapshot, "terminal", v1OnlyReceipt)).toThrow(
      "DOCKER_RECEIPT_INVALID",
    )
    await expect(target.persistTaskWorldPiLiveReceipt(ATTEMPT, v1OnlyReceipt)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_RECORD_INVALID",
    )
  })

  it("admits records only in order and seals a refused attempt to a removed cleanup", async () => {
    const { store: target } = await store()
    const reservation = await reserve(target)
    expect(await target.confirmTaskWorldPiLiveFirstMutation(ATTEMPT, reservation, BINDING)).toBe(
      true,
    )
    await expect(
      target.persistTaskWorldPiLiveRecord(ATTEMPT, "relayCreated", {
        schema: "goppi.task_world_pi_live_relay_created.v1",
        container_id: ID("1"),
        program_source: "request_bound",
        source_digest: REQUEST.relay.source_digest,
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    await target.persistTaskWorldPiLiveRecord(ATTEMPT, "networks", {
      schema: "goppi.task_world_pi_live_networks_created.v1",
      internal_network_id: ID("2"),
      egress_network_id: ID("3"),
    })
    // A relay program that is not the request's is refused unless marked as the test profile.
    await expect(
      target.persistTaskWorldPiLiveRecord(ATTEMPT, "relayCreated", {
        schema: "goppi.task_world_pi_live_relay_created.v1",
        container_id: ID("1"),
        program_source: "request_bound",
        source_digest: `sha256:${"9".repeat(64)}`,
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    const sealed = receipt(reservation)
    await target.persistTaskWorldPiLiveRecord(ATTEMPT, "terminal", sealed)
    await expect(target.persistTaskWorldPiLiveReceipt(ATTEMPT, sealed)).rejects.toThrow(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )
    for (const [key, value] of [
      [
        "relayTerminal",
        {
          schema: "goppi.task_world_pi_live_relay_terminal.v1",
          container_id: null,
          state: "missing",
        },
      ],
      [
        "gatewayTerminal",
        {
          schema: "goppi.task_world_pi_live_gateway_terminal.v1",
          container_id: null,
          state: "missing",
          exit_code: null,
          oom_killed: false,
        },
      ],
      [
        "ledger",
        sealTaskWorldPiLiveLedgerRecord(reservation, {
          status: "absent",
          reason: "gateway_not_started",
        }),
      ],
    ] as const)
      await target.persistTaskWorldPiLiveRecord(ATTEMPT, key, value)
    const ledger = (await target.inspectTaskWorldPiLive(ATTEMPT))?.journal.ledger
    if (!ledger) throw new Error("ledger missing")
    await target.persistTaskWorldPiLiveRecord(
      ATTEMPT,
      "exchange",
      sealTaskWorldPiLiveExchangeRecord(reservation, ledger, {
        status: "collected",
        slots: new Map(),
      }),
    )
    await target.persistTaskWorldPiLiveReceipt(ATTEMPT, sealed)
    // Pre-start records are closed once the terminal is durable.
    await expect(
      target.persistTaskWorldPiLiveRecord(ATTEMPT, "socketVolume", {
        schema: "goppi.task_world_pi_live_socket_volume_created.v1",
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    for (const [key, value] of [
      ["candidateCleaned", { schema: "goppi.docker_container_cleaned.v1", container_id: null }],
      [
        "gatewayCleaned",
        { schema: "goppi.task_world_pi_live_gateway_cleaned.v1", disposition: "not_created" },
      ],
      [
        "relayCleaned",
        { schema: "goppi.task_world_pi_live_relay_cleaned.v1", disposition: "not_created" },
      ],
      [
        "workspaceRemoved",
        { schema: "goppi.task_world_pi_live_workspace_removed.v1", state: "not_created" },
      ],
      [
        "socketVolumeRemoved",
        { schema: "goppi.task_world_pi_live_socket_volume_removed.v1", state: "not_created" },
      ],
      [
        "networksRemoved",
        { schema: "goppi.task_world_pi_live_networks_removed.v1", state: "removed" },
      ],
    ] as const)
      await target.persistTaskWorldPiLiveRecord(ATTEMPT, key, value)
    const final = await target.inspectTaskWorldPiLive(ATTEMPT)
    expect(final?.cleanup).toBe("removed")
    expect(final?.receipt?.termination_reason).toBe("interrupted_before_start")
    expect(
      taskWorldPiLiveAttemptOutcome(final?.journal as NonNullable<typeof final>["journal"]),
    ).toMatchObject({
      provider_contact: { state: "not_contacted" },
      model_completion: { state: "not_reached" },
      q5: { state: "not_run" },
      workspace_quota: { state: "not_measured" },
      collection: { state: "pending" },
    })
  })

  it("admits the request-bound relay and gateway records the owner makes", async () => {
    const { store: target } = await store()
    const reservation = await reserve(target)
    expect(await target.confirmTaskWorldPiLiveFirstMutation(ATTEMPT, reservation, BINDING)).toBe(
      true,
    )
    // Each program digested by the owner as its role, never computed from the sealed request.
    const relay = taskWorldPiLiveProgramDigest("relay", taskWorldPiLiveRequestRelaySource(REQUEST))
    const gateway = taskWorldPiLiveProgramDigest(
      "gateway",
      taskWorldPiLiveRequestGatewaySource(REQUEST),
    )
    for (const [key, value] of [
      [
        "networks",
        {
          schema: "goppi.task_world_pi_live_networks_created.v1",
          internal_network_id: ID("2"),
          egress_network_id: ID("3"),
        },
      ],
      [
        "relayCreated",
        {
          schema: "goppi.task_world_pi_live_relay_created.v1",
          container_id: ID("1"),
          program_source: "request_bound",
          source_digest: relay,
        },
      ],
      [
        "relayStarted",
        { schema: "goppi.task_world_pi_live_relay_started.v1", container_id: ID("1") },
      ],
      ["socketVolume", { schema: "goppi.task_world_pi_live_socket_volume_created.v1" }],
      [
        "workspaceCreated",
        { schema: "goppi.task_world_pi_live_workspace_created.v1", holder_id: ID("4") },
      ],
      [
        "workspaceSeeded",
        {
          schema: "goppi.task_world_pi_live_workspace_seeded.v1",
          status: "seeded",
          usage: { pages: 1, entries: 2 },
        },
      ],
      [
        "gatewayCreated",
        {
          schema: "goppi.task_world_pi_live_gateway_created.v1",
          create_outcome: "created",
          container_id: ID("5"),
        },
      ],
      [
        "gatewayChecked",
        {
          schema: "goppi.task_world_pi_live_gateway_checked.v1",
          container_id: ID("5"),
          program_source: "request_bound",
          source_digest: gateway,
        },
      ],
    ] as const)
      await target.persistTaskWorldPiLiveRecord(ATTEMPT, key, value)
    const journal = (await target.inspectTaskWorldPiLive(ATTEMPT))?.journal
    if (!journal) throw new Error("journal missing")
    expect(taskWorldPiLiveAttemptOutcome(journal).programs).toEqual({
      gateway: "request_bound",
      relay: "request_bound",
    })
  })

  it("seals exchange slots only where the ledger vouches for them", async () => {
    const { store: target } = await store()
    const reservation = await reserve(target)
    const requestBytes = Buffer.from("request")
    const responseBody = "body"
    const text =
      line("started") +
      forwarded(1) +
      line("http_response_received", { request: 1, status: 200 }) +
      settled(1)
    const ledger = sealTaskWorldPiLiveLedgerRecord(reservation, { status: "collected", text })
    const manifest = (entries: Record<string, Buffer>) =>
      canonicalJson({
        slots: Object.entries(entries)
          .sort(([left], [right]) => (left < right ? -1 : 1))
          .map(([name, bytes]) => ({ name, bytes_base64: bytes.toString("base64") })),
      })
    const slots = parseTaskWorldPiExchangeManifest(
      manifest({
        "000001-request.slot": taskWorldPiExchangeV2RecordedSlot(requestBytes),
        "000001-response.slot": taskWorldPiExchangeV2RecordedSlot(Buffer.from(responseBody)),
      }),
    )
    const exchange = sealTaskWorldPiLiveExchangeRecord(reservation, ledger, {
      status: "collected",
      slots,
    })
    expect(exchange.slots).toHaveLength(1)
    // A withheld slot where the ledger settled a recorded one is refused.
    const conflicting = parseTaskWorldPiExchangeManifest(
      manifest({
        "000001-request.slot": taskWorldPiExchangeV2RecordedSlot(requestBytes),
        "000001-response.slot": taskWorldPiExchangeV2WithheldSlot(
          "credential_detected",
          digest(responseBody),
        ),
      }),
    )
    expect(() =>
      sealTaskWorldPiLiveExchangeRecord(reservation, ledger, {
        status: "collected",
        slots: conflicting,
      }),
    ).toThrow("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    // A slot of a request the ledger never admitted is refused.
    const stray = parseTaskWorldPiExchangeManifest(
      manifest({ "000002-request.slot": taskWorldPiExchangeV2RecordedSlot(requestBytes) }),
    )
    const notStarted = sealTaskWorldPiLiveLedgerRecord(reservation, {
      status: "absent",
      reason: "gateway_not_started",
    })
    expect(() =>
      sealTaskWorldPiLiveExchangeRecord(reservation, notStarted, {
        status: "collected",
        slots: stray,
      }),
    ).toThrow("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  })

  it("seals a session cut at its request limit as incomplete, and reads a v1 record as sealed", async () => {
    const text =
      line("started") +
      forwarded(1) +
      line("http_response_received", { request: 1, status: 200 }) +
      settled(1, { finish_reason: "tool_calls" }) +
      line("rejected_request_limit")
    // A gateway that started, then the candidate's and both programs' ends, up to the ledger (46).
    const sealedOn = async () => {
      const { store: target } = await store()
      const reservation = await reserve(target)
      const ledger = sealTaskWorldPiLiveLedgerRecord(reservation, { status: "collected", text })
      expect(await target.confirmTaskWorldPiLiveFirstMutation(ATTEMPT, reservation, BINDING)).toBe(
        true,
      )
      for (const [key, value] of [
        [
          "networks",
          {
            schema: "goppi.task_world_pi_live_networks_created.v1",
            internal_network_id: ID("2"),
            egress_network_id: ID("3"),
          },
        ],
        [
          "relayCreated",
          {
            schema: "goppi.task_world_pi_live_relay_created.v1",
            container_id: ID("1"),
            program_source: "request_bound",
            source_digest: taskWorldPiLiveProgramDigest(
              "relay",
              taskWorldPiLiveRequestRelaySource(REQUEST),
            ),
          },
        ],
        [
          "relayStarted",
          { schema: "goppi.task_world_pi_live_relay_started.v1", container_id: ID("1") },
        ],
        ["socketVolume", { schema: "goppi.task_world_pi_live_socket_volume_created.v1" }],
        [
          "workspaceCreated",
          { schema: "goppi.task_world_pi_live_workspace_created.v1", holder_id: ID("4") },
        ],
        [
          "workspaceSeeded",
          {
            schema: "goppi.task_world_pi_live_workspace_seeded.v1",
            status: "seeded",
            usage: { pages: 1, entries: 2 },
          },
        ],
        [
          "gatewayCreated",
          {
            schema: "goppi.task_world_pi_live_gateway_created.v1",
            create_outcome: "created",
            container_id: ID("5"),
          },
        ],
        [
          "gatewayChecked",
          {
            schema: "goppi.task_world_pi_live_gateway_checked.v1",
            container_id: ID("5"),
            program_source: "request_bound",
            source_digest: taskWorldPiLiveProgramDigest(
              "gateway",
              taskWorldPiLiveRequestGatewaySource(REQUEST),
            ),
          },
        ],
        [
          "gatewayStartIntent",
          {
            schema: "goppi.task_world_pi_live_gateway_start_intended.v1",
            owner_instance_id: reservation.owner.instance_id,
          },
        ],
        ["terminal", receipt(reservation)],
        [
          "relayTerminal",
          {
            schema: "goppi.task_world_pi_live_relay_terminal.v1",
            container_id: null,
            state: "missing",
          },
        ],
        [
          "gatewayTerminal",
          {
            schema: "goppi.task_world_pi_live_gateway_terminal.v1",
            container_id: null,
            state: "missing",
            exit_code: null,
            oom_killed: false,
          },
        ],
      ] as const)
        await target.persistTaskWorldPiLiveRecord(ATTEMPT, key, value)
      return { target, reservation, ledger }
    }
    // Every record sealed now is v2: the gateway refused the agent past its limit, so its session
    // ended before the agent did and the model turn is incomplete.
    const current = await sealedOn()
    expect(current.ledger).toMatchObject({
      schema: "goppi.task_world_pi_live_gateway_ledger.v2",
      provider_contact: { state: "http_response_received", request: 1, status: 200 },
      model_completion: { state: "incomplete", reason: "request_limit_reached" },
      q5: { state: "clean" },
    })
    await current.target.persistTaskWorldPiLiveRecord(ATTEMPT, "ledger", current.ledger)
    expect((await current.target.inspectTaskWorldPiLive(ATTEMPT))?.journal.ledger).toEqual(
      current.ledger,
    )
    // A cut ends a session that never reached the model as well, so its first request refused before
    // forwarding names why; a cut never replaces a turn that was already incomplete.
    const sealedText = (ledgerText: string) =>
      sealTaskWorldPiLiveLedgerRecord(current.reservation, {
        status: "collected",
        text: ledgerText,
      }).model_completion
    expect(
      sealedText(
        line("started") +
          line("admitted", { request: 1 }) +
          line("rejected_before_forward", { request: 1, reason: "request_policy" }),
      ),
    ).toEqual({ state: "incomplete", reason: "request_policy" })
    expect(
      sealedText(
        line("started") +
          line("admitted", { request: 1 }) +
          line("rejected_before_forward", { request: 1, reason: "request_bytes" }),
      ),
    ).toEqual({ state: "incomplete", reason: "request_bytes" })
    expect(
      sealedText(
        line("started") +
          forwarded(1) +
          line("http_response_received", { request: 1, status: 429 }) +
          settled(1, {
            status: 429,
            model_completion: "incomplete",
            completion_reason: "http_status",
            finish_reason: null,
            delivery: "gateway_refusal",
          }) +
          line("rejected_after_deadline"),
      ),
    ).toEqual({ state: "incomplete", reason: "http_status" })
    // The pre-v2 record remains a byte oracle. It cannot be admitted under this candidate's
    // different request digest; rebind the synthetic v1 payload to test its frozen reading.
    const sealedBefore = JSON.parse(
      readFileSync(new URL("./docker-pi-live-ledger-v1.fixture.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>
    expect(sealedBefore).toMatchObject({
      schema: "goppi.task_world_pi_live_gateway_ledger.v1",
      text,
      model_completion: { state: "complete", finish_reason: "tool_calls" },
      content_digest: "sha256:049bfc57e5438d4fdbacf64cb7ef4553262eab2a8b7114d629fac3895b0cd136",
    })
    const earlier = await sealedOn()
    await expect(
      earlier.target.persistTaskWorldPiLiveRecord(ATTEMPT, "ledger", sealedBefore),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    const reboundPayload: Record<string, unknown> = {
      ...sealedBefore,
      request_digest: earlier.reservation.request_digest,
    }
    delete reboundPayload["content_digest"]
    const rebound = {
      ...reboundPayload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:task-world-pi-live-gateway-ledger:v1",
        canonicalJson(reboundPayload),
      ]),
    }
    await expect(
      earlier.target.persistTaskWorldPiLiveRecord(ATTEMPT, "ledger", {
        ...rebound,
        model_completion: current.ledger.model_completion,
      }),
    ).rejects.toThrow("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    await earlier.target.persistTaskWorldPiLiveRecord(ATTEMPT, "ledger", rebound)
    expect((await earlier.target.inspectTaskWorldPiLive(ATTEMPT))?.journal.ledger).toEqual(rebound)
  })

  it("fails closed when a terminal refusal line is truncated after a complete turn", async () => {
    const { store: target } = await store()
    const reservation = await reserve(target)
    const completedTurn =
      line("started") +
      forwarded(1) +
      line("http_response_received", { request: 1, status: 200 }) +
      settled(1, { finish_reason: "tool_calls" })
    const terminalRefusal = line("rejected_request_limit").slice(0, -1)
    const sealed = sealTaskWorldPiLiveLedgerRecord(reservation, {
      status: "collected",
      text: completedTurn + terminalRefusal,
    })
    expect(sealed).toMatchObject({
      schema: "goppi.task_world_pi_live_gateway_ledger.v2",
      status: "collected",
      truncated: true,
      model_completion: { state: "unknown" },
    })
  })

  it("seals a ledger absent from the owned volume as never contacted, and keeps no volume", async () => {
    const { store: target } = await store()
    const reservation = await reserve(target)
    const sealed = sealTaskWorldPiLiveLedgerRecord(reservation, {
      status: "absent",
      reason: "ledger_missing",
    })
    expect(sealed).toMatchObject({
      status: "absent",
      reason: "ledger_missing",
      provider_contact: { state: "not_contacted", reason: "ledger_absent_gateway_never_listened" },
      model_completion: { state: "not_reached" },
      q5: { state: "not_run" },
    })
    const journal = (await target.inspectTaskWorldPiLive(ATTEMPT))?.journal
    if (!journal) throw new Error("journal missing")
    const exchange = sealTaskWorldPiLiveExchangeRecord(reservation, sealed, {
      status: "collected",
      slots: new Map(),
    })
    expect(taskWorldPiLiveSocketVolumeRetained({ ...journal, ledger: sealed, exchange })).toBe(
      false,
    )
    const unreadable = sealTaskWorldPiLiveLedgerRecord(reservation, {
      status: "unavailable",
      reason: "ledger_unreadable",
    })
    expect(taskWorldPiLiveSocketVolumeRetained({ ...journal, ledger: unreadable })).toBe(true)
  })

  it("seals an unreadable ledger with every provider dimension unknown", async () => {
    const { store: target } = await store()
    const reservation = await reserve(target)
    const sealed = sealTaskWorldPiLiveLedgerRecord(reservation, {
      status: "collected",
      text: "not json\n",
    })
    expect(sealed).toMatchObject({
      status: "unavailable",
      reason: "ledger_invalid",
      text: null,
      provider_contact: { state: "unknown", reason: "ledger_unavailable" },
      model_completion: { state: "unknown" },
      q5: { state: "unknown" },
    })
  })
})
