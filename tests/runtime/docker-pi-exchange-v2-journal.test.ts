import { createHash, randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  sealDockerProcessReceipt,
  type TaskWorldPiDockerRequestV5,
  validateTaskWorldPiDockerRequestV5,
} from "../../src/runtime/docker-contracts.js"
import {
  executeTaskWorldPiPod,
  recoverTaskWorldPiPod,
  type TaskWorldPiPodContext,
} from "../../src/runtime/docker-pi-pod-owner.js"
import type {
  DockerAttemptStore,
  DockerReservationV5,
  TaskWorldPiExchangeRecord,
  TaskWorldPiLedgerRecord,
  TaskWorldPiPodRecord,
} from "../../src/runtime/docker-store.js"
import * as dockerStoreModule from "../../src/runtime/docker-store.js"
import * as exchangeV2Module from "../../src/runtime/task-world-pi-exchange-v2.js"
import { taskWorldPiGatewaySourceDigest } from "../../src/runtime/task-world-pi-gateway-source.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { rebindDockerOwnerScopeFixture } from "./docker-owner-scope-fixture.js"
import { createFakeDockerPi, type FakeDockerPiCall } from "./fake-docker-pi.js"
import { taskWorldPiRequest } from "./task-world-pi-request-fixture.js"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

type ExchangeRecord = TaskWorldPiExchangeRecord

type Slice2Exports = Readonly<{
  sealTaskWorldPiExchangeRecord?: (
    reservation: DockerReservationV5,
    outcome: Readonly<{
      status: "collected"
      collector_text: string
      ledger: TaskWorldPiLedgerRecord
      gateway_terminal: NonNullable<
        NonNullable<Awaited<ReturnType<DockerAttemptStore["inspect"]>>>["pod"]
      >["gatewayTerminal"]
    }>,
  ) => ExchangeRecord
  sealTaskWorldPiLedgerRecord: (
    reservation: DockerReservationV5,
    outcome:
      | Readonly<{ status: "collected"; text: string }>
      | Readonly<{
          status: "collected"
          text: string
          exchange: Readonly<{
            artifact: "47-gateway-exchange.json"
            status: "collected"
            reason: null
            content_digest: string
          }>
          candidate_output: Readonly<{
            artifact: "25-candidate-output.json"
            state: "missing"
            reason: "candidate_not_started" | "output_unavailable_after_recovery"
            content_digest: null
          }>
        }>,
  ) => TaskWorldPiLedgerRecord
}>

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("dormant profile-v2 Docker exchange journal", () => {
  it("derives an absent response slot from the verified ledger and rejects an unsupported relation", async () => {
    const fixture = await terminalV2Pod("goppi-v2-exchange-seal-")
    const exports = slice2Exports()
    const requestBytes = Buffer.from('{"model":"example-model-1"}', "utf8")
    const collectorText = collectorManifest([
      {
        request: 1,
        side: "request",
        slot_base64: exchangeV2Module
          .taskWorldPiExchangeV2RecordedSlot(requestBytes)
          .toString("base64"),
      },
    ])
    const ledger = dockerStoreModule.sealTaskWorldPiLedgerRecord(fixture.reservation, {
      status: "collected",
      text: ledgerText(fixture, "unknown_after_forward", "response_commit_failed"),
    })

    const record = exports.sealTaskWorldPiExchangeRecord?.(fixture.reservation, {
      status: "collected",
      collector_text: collectorText,
      ledger,
      gateway_terminal: fixture.gatewayTerminal,
    })

    expect(exports.sealTaskWorldPiExchangeRecord).toBeTypeOf("function")
    expect(record).toMatchObject({
      schema: "goppi.task_world_pi_gateway_exchange.v2",
      status: "collected",
      slots: [
        {
          request: 1,
          request_side: {
            state: "recorded",
            base64: requestBytes.toString("base64"),
          },
          response_side: { state: "missing", reason: "response_commit_failed" },
        },
      ],
    })

    const impossible = dockerStoreModule.sealTaskWorldPiLedgerRecord(fixture.reservation, {
      status: "collected",
      text: ledgerText(fixture, "upstream_completed"),
    })
    expect(() =>
      exports.sealTaskWorldPiExchangeRecord?.(fixture.reservation, {
        status: "collected",
        collector_text: collectorText,
        ledger: impossible,
        gateway_terminal: fixture.gatewayTerminal,
      }),
    ).toThrowError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  })

  it("publishes immutable 47 before citing it from 46 v2", async () => {
    const fixture = await terminalV2Pod("goppi-v2-exchange-order-")
    const { exchange, ledger } = slice2Records(fixture)

    await expect(persistPiRecord(fixture.store, fixture.attemptId, ledger)).rejects.toThrowError(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )

    await persistPiRecord(fixture.store, fixture.attemptId, exchange)
    await persistPiRecord(fixture.store, fixture.attemptId, exchange)
    await persistPiRecord(fixture.store, fixture.attemptId, ledger)

    const snapshot = await fixture.store.inspect(fixture.attemptId)
    expect(snapshot?.pod).toMatchObject({
      exchange: { content_digest: exchange.content_digest },
      ledger: {
        exchange: { content_digest: exchange.content_digest },
        candidate_output: {
          state: "missing",
          reason: "output_unavailable_after_recovery",
          content_digest: null,
        },
      },
    })

    await expect(
      persistPiRecord(fixture.store, fixture.attemptId, {
        ...exchange,
        content_digest: `sha256:${"f".repeat(64)}`,
      }),
    ).rejects.toThrow()
  })

  it("lets same-host recovery finish missing 47, 46 and receipt without a process restart", async () => {
    const fixture = await terminalV2Pod("goppi-v2-exchange-recovery-")
    const receipt = fixture.receipt

    await expect(fixture.store.persistReceipt(fixture.attemptId, receipt)).rejects.toThrowError(
      "DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID",
    )

    const recovery = await dockerStoreModule.createDockerAttemptStore(fixture.root)
    expect(await recovery.reserveRecovery(fixture.attemptId)).toBe("reserved")
    const { exchange, ledger } = slice2Records({ ...fixture, store: recovery })
    await persistPiRecord(recovery, fixture.attemptId, exchange)
    await persistPiRecord(recovery, fixture.attemptId, ledger)
    await recovery.persistReceipt(fixture.attemptId, receipt)
    await recovery.releaseRecovery(fixture.attemptId)

    const settled = await recovery.inspect(fixture.attemptId)
    expect(settled?.receipt?.content_digest).toBe(receipt.content_digest)
    expect(settled?.pod).toMatchObject({
      exchange: { content_digest: exchange.content_digest },
      ledger: { content_digest: ledger.content_digest },
    })
  })

  it("does not return a cached gateway exchange after its task namespace is replaced", async () => {
    const fixture = await terminalV2Pod("goppi-v2-exchange-namespace-replaced-")
    const { exchange, ledger } = slice2Records(fixture)
    await persistPiRecord(fixture.store, fixture.attemptId, exchange)
    await persistPiRecord(fixture.store, fixture.attemptId, ledger)
    await fixture.store.persistReceipt(fixture.attemptId, fixture.receipt)

    const namespace = join(fixture.root, ".goppi/docker-attempts")
    const replaced = join(fixture.root, ".goppi/docker-attempts-original")
    const reader = await dockerStoreModule.openDockerAttemptReader(fixture.root, {
      afterGatewaySnapshotRead: async () => {
        await rename(namespace, replaced)
        await mkdir(namespace, { mode: 0o700 })
      },
    })
    const snapshot = await reader.inspect(fixture.attemptId)
    if (snapshot === null) throw new Error("the gateway snapshot is readable")

    await expect(
      reader.readTaskWorldPiGatewayExchange(fixture.attemptId, snapshot),
    ).resolves.toEqual({ kind: "invalid" })
    expect(await readdir(namespace)).toEqual([])
    expect(await readdir(join(replaced, fixture.attemptId))).toContain("47-gateway-exchange.json")
  })

  it("pins the v5 gateway exchange, ledger and candidate-output absence in one evidence read", async () => {
    const fixture = await terminalV2Pod("goppi-v2-exchange-evidence-snapshot-")
    const { exchange, ledger } = slice2Records(fixture)
    await persistPiRecord(fixture.store, fixture.attemptId, exchange)
    await persistPiRecord(fixture.store, fixture.attemptId, ledger)
    await fixture.store.persistReceipt(fixture.attemptId, fixture.receipt)

    const reader = await dockerStoreModule.openDockerAttemptReader(fixture.root)
    const evidence = await reader.inspectEvidence(fixture.attemptId)
    expect(evidence.kind).toBe("present")
    if (evidence.kind !== "present") throw new Error("v5 evidence should be present")
    expect(evidence.value.reservation.schema).toBe("goppi.docker_attempt_reservation.v5")
    expect(evidence.value.pod?.exchange?.content_digest).toBe(exchange.content_digest)
    expect(evidence.value.pod?.ledger?.content_digest).toBe(ledger.content_digest)
    for (const path of ["46-gateway-ledger.json", "47-gateway-exchange.json", "receipt.json"])
      expect(evidence.record_digests).toContainEqual(
        expect.objectContaining({
          path: `.goppi/docker-attempts/${fixture.attemptId}/${path}`,
          state: "present",
          sha256: expect.stringMatching(/^sha256:/),
        }),
      )
    expect(evidence.artifacts.pi_candidate_output).toMatchObject({
      state: "absent",
      value: null,
      sha256: null,
    })
    expect(
      evidence.record_digests.find((record) => record.path.endsWith("/25-candidate-output.json")),
    ).toMatchObject({ state: "absent", sha256: null })
  })

  it("does not reuse a known gateway snapshot across readers or a direct record replacement", async () => {
    const fixture = await terminalV2Pod("goppi-v2-exchange-snapshot-replaced-")
    const { exchange, ledger } = slice2Records(fixture)
    await persistPiRecord(fixture.store, fixture.attemptId, exchange)
    await persistPiRecord(fixture.store, fixture.attemptId, ledger)
    await fixture.store.persistReceipt(fixture.attemptId, fixture.receipt)

    const snapshotReader = await dockerStoreModule.openDockerAttemptReader(fixture.root)
    const known = await snapshotReader.inspect(fixture.attemptId)
    if (known === null) throw new Error("the gateway snapshot is readable")
    const otherReader = await dockerStoreModule.openDockerAttemptReader(fixture.root)
    await expect(
      otherReader.readTaskWorldPiGatewayExchange(fixture.attemptId, known),
    ).resolves.toEqual({ kind: "invalid" })

    const exchangePath = join(
      fixture.root,
      ".goppi/docker-attempts",
      fixture.attemptId,
      "47-gateway-exchange.json",
    )
    const currentReader = await dockerStoreModule.openDockerAttemptReader(fixture.root, {
      afterGatewaySnapshotRead: async () => {
        await rename(exchangePath, `${exchangePath}.original`)
        await writeFile(exchangePath, "{}\n", "utf8")
      },
    })
    const currentSnapshot = await currentReader.inspect(fixture.attemptId)
    if (currentSnapshot === null) throw new Error("the gateway snapshot is readable")
    await expect(
      currentReader.readTaskWorldPiGatewayExchange(fixture.attemptId, currentSnapshot),
    ).resolves.toEqual({ kind: "invalid" })
  })

  it("lets the owner recover from 45 through 47, 46 and receipt without restarting workloads", async () => {
    const fixture = await ownerRecoveryFixture()
    let refuseExchange = true
    const interrupted: TaskWorldPiPodContext = {
      ...fixture.context,
      getStore: async () => {
        const store = await dockerStoreModule.createDockerAttemptStore(fixture.projectRoot)
        return {
          ...store,
          persistTaskWorldPiRecord: async (attemptId, record) => {
            if (refuseExchange && record.schema === "goppi.task_world_pi_gateway_exchange.v2") {
              refuseExchange = false
              throw new Error("injected 47 publication failure")
            }
            await store.persistTaskWorldPiRecord(attemptId, record)
          },
        }
      },
    }

    const first = await executeTaskWorldPiPod(interrupted, fixture.request, {
      confirmBinding: () => true,
      gatewayEnvironment: {},
    })
    expect(first).toMatchObject({ kind: "unavailable", retryable: true })

    const store = await dockerStoreModule.createDockerAttemptStore(fixture.projectRoot)
    const at45 = await store.inspect(fixture.attemptId)
    const beforeEntries = await readdir(fixture.journal)
    expect(at45).toMatchObject({
      terminalObserved: { termination_reason: "completed" },
      receipt: null,
      pod: { gatewayTerminal: {}, exchange: null, ledger: null },
    })
    expect(beforeEntries).toEqual(
      expect.arrayContaining(["30-terminal-observed.json", "45-gateway-terminal.json"]),
    )
    for (const missing of [
      "47-gateway-exchange.json",
      "46-gateway-ledger.json",
      "receipt.json",
      "40-receipt-persisted.json",
    ])
      expect(beforeEntries).not.toContain(missing)
    if (at45 === null || at45.container === null || at45.pod?.gateway == null)
      throw new Error("owner recovery fixture did not reach candidate and gateway checkpoints")
    const workloadIds = [at45.container.container_id, at45.pod.gateway.container_id]
    const startsBefore = workloadStarts(await fixture.fake.calls(), workloadIds)

    await rewriteOwnerAsGone(fixture.journal)
    await expect(recoverTaskWorldPiPod(fixture.context, fixture.attemptId)).resolves.toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "completed" },
    })

    const settled = await store.inspect(fixture.attemptId)
    expect(settled).toMatchObject({
      receipt: { termination_reason: "completed" },
      pod: {
        exchange: { schema: "goppi.task_world_pi_gateway_exchange.v2" },
        ledger: { schema: "goppi.task_world_pi_gateway_ledger.v2" },
      },
    })
    expect(workloadStarts(await fixture.fake.calls(), workloadIds)).toBe(startsBefore)
  }, 30_000)

  it.each([
    ["empty", "", null],
    ["invalid", "not-json\n", "ledger_invalid"],
  ] as const)(
    "recovers a gateway-started %s ledger as unavailable evidence without claiming exchange completion",
    async (_label, ledgerText, ledgerReason) => {
      const fixture = await ownerRecoveryFixture({ ledgerText })
      let refuseExchange = true
      const interrupted: TaskWorldPiPodContext = {
        ...fixture.context,
        getStore: async () => {
          const store = await dockerStoreModule.createDockerAttemptStore(fixture.projectRoot)
          return {
            ...store,
            persistTaskWorldPiRecord: async (attemptId, record) => {
              if (refuseExchange && record.schema === "goppi.task_world_pi_gateway_exchange.v2") {
                refuseExchange = false
                throw new Error("injected 47 publication failure")
              }
              await store.persistTaskWorldPiRecord(attemptId, record)
            },
          }
        },
      }
      const first = await executeTaskWorldPiPod(interrupted, fixture.request, {
        confirmBinding: () => true,
        gatewayEnvironment: {},
      })
      expect(first).toMatchObject({ kind: "unavailable", retryable: true })

      const store = await dockerStoreModule.createDockerAttemptStore(fixture.projectRoot)
      const at45 = await store.inspect(fixture.attemptId)
      if (at45 === null || at45.container === null || at45.pod?.gateway == null)
        throw new Error("invalid-ledger fixture did not reach candidate and gateway checkpoints")
      const workloadIds = [at45.container.container_id, at45.pod.gateway.container_id]
      const startsBefore = workloadStarts(await fixture.fake.calls(), workloadIds)

      await rewriteOwnerAsGone(fixture.journal)
      await expect(
        recoverTaskWorldPiPod(fixture.context, fixture.attemptId),
      ).resolves.toMatchObject({
        kind: "recovered",
        receipt: { termination_reason: "completed" },
        cleanup: "retained_for_operator",
      })

      expect(await store.inspect(fixture.attemptId)).toMatchObject({
        receipt: { termination_reason: "completed" },
        cleanup: "retained_for_operator",
        pod: {
          exchange: {
            schema: "goppi.task_world_pi_gateway_exchange.v2",
            status: "unavailable",
            reason: "collector_rejected",
            slots: [],
          },
          ledger: {
            schema: "goppi.task_world_pi_gateway_ledger.v2",
            status: "collected",
            reason: ledgerReason,
            exchange: { status: "unavailable", reason: "collector_rejected" },
          },
          volumeRemoval: { state: "retained_for_operator" },
        },
      })
      expect(workloadStarts(await fixture.fake.calls(), workloadIds)).toBe(startsBefore)
    },
    30_000,
  )

  it("measures one complete profile-v2 owner attempt through 47, 46, receipt and readers", async () => {
    const fixture = await ownerRecoveryFixture({ completeExchange: true })
    await expect(
      executeTaskWorldPiPod(fixture.context, fixture.request, {
        confirmBinding: () => true,
        gatewayEnvironment: {},
      }),
    ).resolves.toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "completed" },
    })

    const store = await dockerStoreModule.createDockerAttemptStore(fixture.projectRoot)
    const snapshot = await store.inspect(fixture.attemptId)
    const exchange = snapshot?.pod?.exchange
    const ledger = snapshot?.pod?.ledger
    expect(snapshot?.receipt).not.toBeNull()
    expect(exchange).toMatchObject({
      schema: "goppi.task_world_pi_gateway_exchange.v2",
      status: "collected",
      slots: [{ request: 1 }],
    })
    expect(ledger).toMatchObject({
      schema: "goppi.task_world_pi_gateway_ledger.v2",
      exchange: {
        artifact: "47-gateway-exchange.json",
        status: "collected",
        content_digest: exchange?.content_digest,
      },
      candidate_output: { artifact: "25-candidate-output.json", state: "recorded" },
    })
    if (ledger?.schema !== "goppi.task_world_pi_gateway_ledger.v2")
      throw new Error("complete exchange did not publish a v2 ledger")
    if (exchange?.status !== "collected") throw new Error("complete exchange was not collected")
    const slot = exchange.slots[0]
    if (slot?.request_side.state !== "recorded" || slot.response_side.state !== "recorded")
      throw new Error("complete exchange did not retain both recorded sides")
    expect(Buffer.from(slot.request_side.base64, "base64")).toEqual(fixture.requestBytes)
    expect(Buffer.from(slot.response_side.base64, "base64")).toEqual(fixture.responseBytes)

    const rawBytes = slot.request_side.size_bytes + slot.response_side.size_bytes
    const rawBudget = 512 * 1024
    expect(rawBytes).toBe(fixture.requestBytes.byteLength + fixture.responseBytes.byteLength)
    expect(rawBytes).toBeLessThan(rawBudget)
    expect(rawBudget - rawBytes).toBe(524_229)

    const reader = await dockerStoreModule.openDockerAttemptReader(fixture.projectRoot)
    await expect(reader.readTaskWorldPiGatewayExchange(fixture.attemptId)).resolves.toEqual({
      kind: "collected",
      record: exchange,
    })
    const candidate = await reader.readTaskWorldPiCandidateOutput(fixture.attemptId)
    expect(candidate).toMatchObject({ kind: "recorded" })
    expect(ledger?.candidate_output.content_digest).toBe(
      candidate.kind === "recorded" ? candidate.content_digest : null,
    )
  }, 30_000)

  it("requires a pre-start ledger to cite candidate_not_started", async () => {
    const wrong = await terminalV2PodBeforeCandidateStart("goppi-v2-pre-start-citation-wrong-")
    const wrongRecords = slice2Records(wrong, "output_unavailable_after_recovery")
    await persistPiRecord(wrong.store, wrong.attemptId, wrongRecords.exchange)

    await expect(
      persistPiRecord(wrong.store, wrong.attemptId, wrongRecords.ledger),
    ).rejects.toThrowError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")

    const correct = await terminalV2PodBeforeCandidateStart("goppi-v2-pre-start-citation-correct-")
    const correctRecords = slice2Records(correct, "candidate_not_started")
    await persistPiRecord(correct.store, correct.attemptId, correctRecords.exchange)
    await persistPiRecord(correct.store, correct.attemptId, correctRecords.ledger)

    expect((await correct.store.inspect(correct.attemptId))?.pod?.ledger).toMatchObject({
      candidate_output: {
        state: "missing",
        reason: "candidate_not_started",
        content_digest: null,
      },
    })
  })

  it("keeps the profile-v1 ledger bytes frozen", async () => {
    const fixture = await reservedV2Pod("goppi-v1-ledger-golden-", false)
    const record = dockerStoreModule.sealTaskWorldPiLedgerRecord(fixture.reservation, {
      status: "absent",
      reason: "gateway_not_started",
    })

    expect(canonicalJson(record)).toBe(
      '{"attempt_id":"pi-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","content_digest":"sha256:36677ca8e52c44e414c2d9bca23c095b692d892123e8b71436debf83ae33c148","reason":"gateway_not_started","request_digest":"sha256:369eb20f259d8fd7c2ec9415537c98ce6b15b4e4b5dc0c7b13b1b66e4f88cd42","schema":"goppi.task_world_pi_gateway_ledger.v1","sha256":null,"size_bytes":null,"status":"absent","summary":null,"text":null}',
    )
  })

  it("returns no exchange record for absent, v1, and incomplete v2 journals", async () => {
    const emptyRoot = await mkdtemp(join(tmpdir(), "goppi-v2-exchange-reader-empty-"))
    roots.add(emptyRoot)
    await expect(readGatewayExchange(emptyRoot, `pi-${"e".repeat(32)}`)).resolves.toEqual({
      kind: "not_recorded",
    })

    const v1 = await reservedV2Pod("goppi-v2-exchange-reader-v1-", false)
    await expect(readGatewayExchange(v1.root, v1.attemptId)).resolves.toEqual({
      kind: "not_recorded",
    })

    const v2 = await terminalV2Pod("goppi-v2-exchange-reader-pending-")
    await expect(readGatewayExchange(v2.root, v2.attemptId)).resolves.toEqual({
      kind: "pending",
      missing: "exchange",
    })
    const { exchange, ledger } = slice2Records(v2)
    await persistPiRecord(v2.store, v2.attemptId, exchange)
    await expect(readGatewayExchange(v2.root, v2.attemptId)).resolves.toEqual({
      kind: "pending",
      missing: "ledger",
    })
    await persistPiRecord(v2.store, v2.attemptId, ledger)
    await expect(readGatewayExchange(v2.root, v2.attemptId)).resolves.toEqual({
      kind: "pending",
      missing: "receipt",
    })
  })

  it("returns raw collected slots only after the verified 47, 46 and receipt chain", async () => {
    const fixture = await terminalV2Pod("goppi-v2-exchange-reader-collected-")
    const { exchange, ledger } = slice2Records(fixture)
    await persistPiRecord(fixture.store, fixture.attemptId, exchange)
    await persistPiRecord(fixture.store, fixture.attemptId, ledger)
    await fixture.store.persistReceipt(fixture.attemptId, fixture.receipt)

    await expect(readGatewayExchange(fixture.root, fixture.attemptId)).resolves.toEqual({
      kind: "collected",
      record: exchange,
    })
  })

  it("returns verified unavailable evidence and collapses deterministic corruption to invalid", async () => {
    const unavailable = await terminalV2Pod("goppi-v2-exchange-reader-unavailable-")
    const exchange = dockerStoreModule.sealTaskWorldPiExchangeRecord(unavailable.reservation, {
      status: "unavailable",
      reason: "exchange_conflict",
    })
    const ledger = dockerStoreModule.sealTaskWorldPiLedgerRecord(unavailable.reservation, {
      status: "unavailable",
      reason: "collector_rejected",
      exchange: {
        artifact: "47-gateway-exchange.json",
        status: "unavailable",
        reason: "exchange_conflict",
        content_digest: exchange.content_digest,
      },
      candidate_output: {
        artifact: "25-candidate-output.json",
        state: "missing",
        reason: "output_unavailable_after_recovery",
        content_digest: null,
      },
    })
    await persistPiRecord(unavailable.store, unavailable.attemptId, exchange)
    await persistPiRecord(unavailable.store, unavailable.attemptId, ledger)
    await unavailable.store.persistReceipt(unavailable.attemptId, unavailable.receipt)

    await expect(readGatewayExchange(unavailable.root, unavailable.attemptId)).resolves.toEqual({
      kind: "unavailable",
      record: exchange,
    })

    await writeFile(
      join(
        unavailable.root,
        ".goppi",
        "docker-attempts",
        unavailable.attemptId,
        "46-gateway-ledger.json",
      ),
      "{}\n",
      "utf8",
    )
    await expect(readGatewayExchange(unavailable.root, unavailable.attemptId)).resolves.toEqual({
      kind: "invalid",
    })
  })
})

async function readGatewayExchange(root: string, attemptId: string) {
  const reader = await dockerStoreModule.openDockerAttemptReader(root)
  return reader.readTaskWorldPiGatewayExchange(attemptId)
}

function slice2Exports(): Slice2Exports {
  return dockerStoreModule as unknown as Slice2Exports
}

function collectorManifest(
  slots: readonly Readonly<{
    request: number
    side: "request" | "response"
    slot_base64: string
  }>[],
): string {
  return canonicalJson({
    slots: slots.map((slot) => ({
      name: `${String(slot.request).padStart(6, "0")}-${slot.side}.slot`,
      bytes_base64: slot.slot_base64,
    })),
  })
}

function ledgerText(
  fixture: Pick<Awaited<ReturnType<typeof terminalV2Pod>>, "attemptId" | "reservation">,
  state: "unknown_after_forward" | "upstream_completed",
  reason?: "response_commit_failed",
): string {
  const event = (value: Readonly<Record<string, unknown>>) =>
    `${JSON.stringify({
      task_id: fixture.reservation.request.task_id,
      attempt_id: fixture.attemptId,
      request: 1,
      ...value,
    })}\n`
  return [
    event({ state: "admitted" }),
    event({ state: "forwarded" }),
    event(reason === undefined ? { state } : { state, reason }),
  ].join("")
}

function slice2Records(
  fixture: Awaited<ReturnType<typeof terminalV2Pod>>,
  candidateReason:
    | "candidate_not_started"
    | "output_unavailable_after_recovery" = "output_unavailable_after_recovery",
) {
  const exports = slice2Exports()
  const requestBytes = Buffer.from('{"model":"example-model-1"}', "utf8")
  const ledgerV1 = dockerStoreModule.sealTaskWorldPiLedgerRecord(fixture.reservation, {
    status: "collected",
    text: ledgerText(fixture, "unknown_after_forward", "response_commit_failed"),
  })
  const exchange = exports.sealTaskWorldPiExchangeRecord?.(fixture.reservation, {
    status: "collected",
    collector_text: collectorManifest([
      {
        request: 1,
        side: "request",
        slot_base64: exchangeV2Module
          .taskWorldPiExchangeV2RecordedSlot(requestBytes)
          .toString("base64"),
      },
    ]),
    ledger: ledgerV1,
    gateway_terminal: fixture.gatewayTerminal,
  })
  expect(exports.sealTaskWorldPiExchangeRecord).toBeTypeOf("function")
  if (exchange === undefined) throw new Error("SLICE2_EXCHANGE_SEALER_MISSING")
  const ledger = exports.sealTaskWorldPiLedgerRecord(fixture.reservation, {
    status: "collected",
    text: ledgerV1.text ?? "",
    exchange: {
      artifact: "47-gateway-exchange.json",
      status: "collected",
      reason: null,
      content_digest: exchange.content_digest,
    },
    candidate_output: {
      artifact: "25-candidate-output.json",
      state: "missing",
      reason: candidateReason,
      content_digest: null,
    },
  })
  return { exchange, ledger }
}

async function persistPiRecord(
  store: DockerAttemptStore,
  attemptId: string,
  record: ExchangeRecord | TaskWorldPiLedgerRecord,
): Promise<void> {
  await store.persistTaskWorldPiRecord(attemptId, record as unknown as TaskWorldPiPodRecord)
}

async function terminalV2Pod(prefix: string) {
  const fixture = await reservedV2Pod(prefix, true)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.volume)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.gateway)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.gatewayCheck)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.gatewayStart)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, {
    schema: "goppi.task_world_pi_precreate_checked.v1",
    status: "matches_request",
    binding_check: "caller_confirmed",
  })
  await fixture.store.persistContainer(fixture.attemptId, fixture.candidate)
  await fixture.store.persistMountCheck(fixture.attemptId, fixture.mount)
  await fixture.store.persistStartIntent(fixture.attemptId)
  await fixture.store.persistTerminalObserved(fixture.attemptId, fixture.receipt)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.gatewayTerminal)
  return fixture
}

async function terminalV2PodBeforeCandidateStart(prefix: string) {
  const fixture = await reservedV2Pod(prefix, true)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.volume)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.gateway)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.gatewayCheck)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.gatewayStart)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, {
    schema: "goppi.task_world_pi_precreate_checked.v1",
    status: "matches_request",
    binding_check: "caller_confirmed",
  })
  await fixture.store.persistContainer(fixture.attemptId, fixture.candidate)
  await fixture.store.persistMountCheck(fixture.attemptId, fixture.mount)
  const { content_digest: _digest, ...receipt } = fixture.receipt
  const interrupted = sealDockerProcessReceipt({
    ...receipt,
    termination_reason: "interrupted_before_start",
    exit_code: null,
    observed_started_at: null,
    duration_ms: null,
  })
  await fixture.store.persistTerminalObserved(fixture.attemptId, interrupted)
  await fixture.store.persistTaskWorldPiRecord(fixture.attemptId, fixture.gatewayTerminal)
  return { ...fixture, receipt: interrupted }
}

async function reservedV2Pod(prefix: string, v2: boolean) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.add(root)
  const store = await dockerStoreModule.createDockerAttemptStore(root)
  const historical = taskWorldPiRequest({ maxRequests: 1 })
  const source = exchangeV2Module.taskWorldPiExchangeV2RequestGatewaySource({
    task_id: historical.task_id,
    attempt_id: historical.attempt_id,
    model: historical.model,
    candidate: historical.candidate,
    gateway: historical.gateway,
  })
  const request = v2
    ? {
        ...historical,
        profile: "pi_socket_v2" as const,
        gateway: {
          ...historical.gateway,
          source_digest: taskWorldPiGatewaySourceDigest(source),
        },
      }
    : historical
  const validated = validateTaskWorldPiDockerRequestV5(request)
  if (!validated.ok) throw new Error(validated.code)
  const containerName = dockerStoreModule.dockerContainerName(
    store.projectScopeId,
    request.attempt_id,
  )
  const result = await store.reserveTaskWorldPi({
    attempt_id: request.attempt_id,
    request_digest: validated.requestDigest,
    image_repo_digest: request.candidate.image_repo_digest,
    image_id: `sha256:${"a".repeat(64)}`,
    platform: "linux",
    architecture: "arm64",
    container_name: containerName,
    project_scope_id: store.projectScopeId,
    request: validated.request,
    gateway: {
      image_repo_digest: request.gateway.image_repo_digest,
      image_id: `sha256:${"b".repeat(64)}`,
      container_name: `${containerName}-gateway`,
    },
    volume_name: `${containerName}-sock`,
    collector_name: `${containerName}-collector`,
  })
  if (result.kind !== "reserved") throw new Error("fixture reservation existed")
  const reservation = result.reservation
  const candidateId = "c".repeat(64)
  const gatewayId = "d".repeat(64)
  const receipt = sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: reservation.request_digest,
    image_repo_digest: reservation.image_repo_digest,
    image_id: reservation.image_id,
    platform: "linux",
    architecture: "arm64",
    container_id: candidateId,
    termination_reason: "completed",
    exit_code: 0,
    oom_killed: false,
    output_available: false,
    stdout_digest: null,
    stderr_digest: null,
    observed_started_at: "2026-11-18T00:00:00.000Z",
    observed_finished_at: "2026-11-18T00:00:01.000Z",
    duration_ms: 1_000,
  })
  return {
    root,
    store,
    attemptId: request.attempt_id,
    reservation,
    receipt,
    volume: {
      schema: "goppi.task_world_pi_volume_created.v1" as const,
      volume_name: reservation.volume_name,
    },
    gateway: {
      schema: "goppi.task_world_pi_gateway_created.v1" as const,
      container_id: gatewayId,
      container_name: reservation.gateway.container_name,
      image_id: reservation.gateway.image_id,
    },
    gatewayCheck: dockerStoreModule.sealTaskWorldPiGatewayCheck({
      schema: "goppi.task_world_pi_gateway_checked.v1",
      container_id: gatewayId,
      volume_name: reservation.volume_name,
      volume_target: "/goppi/gateway",
      volume_rw: true,
      user: "0:0",
      network: "none",
      readonly_rootfs: true,
      cap_add: "CHOWN",
      memory_bytes: request.limits.gateway.memory_bytes,
      nano_cpus: 1_000_000_000,
      pids: request.limits.gateway.pids,
      source_digest: request.gateway.source_digest,
    }),
    gatewayStart: {
      schema: "goppi.task_world_pi_gateway_start_intended.v1" as const,
      owner_instance_id: store.owner.instance_id,
    },
    gatewayTerminal: {
      schema: "goppi.task_world_pi_gateway_terminal.v2" as const,
      container_id: gatewayId,
      state: "killed" as const,
      ownership: "exact" as const,
      exit_code: 137,
      oom_killed: false,
      observed_started_at: "2026-11-18T00:00:00.000Z",
      observed_finished_at: "2026-11-18T00:00:01.000Z",
      end_disposition: "observed_stopped" as const,
    },
    candidate: {
      schema: "goppi.docker_container_created.v1" as const,
      container_id: candidateId,
      container_name: reservation.container_name,
      image_id: reservation.image_id,
    },
    mount: dockerStoreModule.sealTaskWorldPiMountCheckpoint({
      schema: "goppi.task_world_pi_mount_checked.v1",
      container_id: candidateId,
      workspace_source: request.workspace.canonical_path,
      workspace_target: "/work",
      workspace_rw: true,
      controls_source: request.controls.canonical_path,
      controls_target: "/goppi/controls",
      controls_rw: false,
      volume_name: reservation.volume_name,
      volume_target: "/goppi/gateway",
      volume_rw: false,
      git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
      user: `${request.candidate.user.uid}:${request.candidate.user.gid}`,
      network: "none",
      readonly_rootfs: true,
      memory_bytes: request.limits.candidate.memory_bytes,
      nano_cpus: 1_000_000_000,
      pids: request.limits.candidate.pids,
    }),
  }
}

async function ownerRecoveryFixture(
  options: Readonly<{ completeExchange?: boolean; ledgerText?: string }> = {},
) {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-v2-owner-recovery-"))
  roots.add(root)
  const attemptId = `pi-${randomBytes(16).toString("hex")}`
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "attempts")
  const workspace = join(workspaceRoot, attemptId, "workspace")
  const controls = join(workspaceRoot, attemptId, "controls")
  await mkdir(projectRoot, { mode: 0o700 })
  await mkdir(join(workspace, "src"), { recursive: true, mode: 0o700 })
  await mkdir(join(workspace, ".git"), { mode: 0o700 })
  await writeFile(join(workspace, "src/state.js"), "export const state = 'broken'\n")
  await mkdir(controls, { mode: 0o755 })
  await writeFile(join(controls, "models.json"), "{}", { mode: 0o444 })
  await writeFile(join(controls, "settings.json"), "{}", { mode: 0o444 })

  const candidateImage = `goppi-pi@sha256:${"c".repeat(64)}`
  const gatewayImage = `node@sha256:${"d".repeat(64)}`
  const historical = taskWorldPiRequest({
    attemptId,
    workspacePath: workspace,
    workspaceIdentity: pathIdentity(workspace),
    baseFiles: scanTaskWorldWorkspace(workspace).files,
    allowedWritePaths: ["src/state.js"],
    controlsPath: controls,
    controlsIdentity: pathIdentity(controls),
    modelsSha256: sha256Text(await readFile(join(controls, "models.json"), "utf8")),
    settingsSha256: sha256Text(await readFile(join(controls, "settings.json"), "utf8")),
    user: { uid: process.getuid?.() ?? 1, gid: process.getgid?.() ?? 1 },
    candidateImage,
    gatewayImage,
    maxRequests: 1,
  })
  const source = exchangeV2Module.taskWorldPiExchangeV2RequestGatewaySource({
    task_id: historical.task_id,
    attempt_id: historical.attempt_id,
    model: historical.model,
    candidate: historical.candidate,
    gateway: historical.gateway,
  })
  const request: TaskWorldPiDockerRequestV5 = {
    ...historical,
    profile: "pi_socket_v2",
    gateway: {
      ...historical.gateway,
      source_digest: taskWorldPiGatewaySourceDigest(source),
    },
  }
  const requestBytes = Buffer.from('{"model":"example-model-1"}', "utf8")
  const responseBytes = Buffer.from('{"type":"message","text":"done"}', "utf8")
  const fake = await createFakeDockerPi(
    root,
    {
      [candidateImage]: {
        id: `sha256:${"1".repeat(64)}`,
        env: ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp/goppi-home"],
      },
      [gatewayImage]: {
        id: `sha256:${"2".repeat(64)}`,
        env: ["PATH=/usr/local/bin:/usr/bin:/bin"],
      },
    },
    {
      journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
      collector: "ok",
      candidateStdout: '{"type":"agent_settled"}\n',
      ledger:
        options.ledgerText ??
        ownerLedgerText(request.task_id, attemptId, options.completeExchange === true),
      exchange: collectorManifest([
        {
          request: 1,
          side: "request",
          slot_base64: exchangeV2Module
            .taskWorldPiExchangeV2RecordedSlot(requestBytes)
            .toString("base64"),
        },
        ...(options.completeExchange === true
          ? [
              {
                request: 1,
                side: "response" as const,
                slot_base64: exchangeV2Module
                  .taskWorldPiExchangeV2RecordedSlot(responseBytes)
                  .toString("base64"),
              },
            ]
          : []),
      ]),
    },
  )
  const context: TaskWorldPiPodContext = {
    getStore: () => dockerStoreModule.createDockerAttemptStore(projectRoot),
    executable: fake.executable,
    roots: { projectRoot, workspaceRoot },
  }
  return {
    attemptId,
    projectRoot,
    journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
    request,
    fake,
    context,
    requestBytes,
    responseBytes,
  }
}

function ownerLedgerText(taskId: string, attemptId: string, complete = false): string {
  const event = (value: Readonly<Record<string, unknown>>) =>
    `${JSON.stringify({ task_id: taskId, attempt_id: attemptId, request: 1, ...value })}\n`
  return [
    event({ state: "admitted" }),
    event({ state: "forwarded" }),
    event(
      complete
        ? { state: "upstream_completed" }
        : { state: "unknown_after_forward", reason: "response_commit_failed" },
    ),
  ].join("")
}

function workloadStarts(calls: readonly FakeDockerPiCall[], ids: readonly string[]): number {
  return calls.filter((call) => call.argv[0] === "start" && ids.includes(call.argv.at(-1) ?? ""))
    .length
}

async function rewriteOwnerAsGone(journal: string): Promise<void> {
  const path = join(journal, "00-reserved.json")
  const previousReservationText = await readFile(path, "utf8")
  const stored = JSON.parse(previousReservationText) as Readonly<{
    schema: unknown
    reservation: Readonly<{ owner: object }>
    daemon_binding: unknown
  }>
  const reservation = stored.reservation
  const payload = {
    schema: stored.schema,
    reservation: {
      ...reservation,
      owner: { ...(reservation.owner as object), pid: UNALLOCATABLE_PID },
    },
    daemon_binding: stored.daemon_binding,
  }
  await writeFile(
    path,
    `${canonicalJson({
      ...payload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:docker-attempt-reservation-bound:v1",
        canonicalJson(payload),
      ]),
    })}\n`,
    { mode: 0o600 },
  )
  await rebindDockerOwnerScopeFixture(journal, previousReservationText)
}

function pathIdentity(path: string) {
  const stats = lstatSync(path, { bigint: true })
  return {
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    mode: Number(stats.mode),
  }
}

function sha256Text(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}
