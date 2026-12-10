import { lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const publicationRace = vi.hoisted(() => ({
  immutableParent: undefined as string | undefined,
  atomicTarget: undefined as string | undefined,
  deleteMarkerAfterRead: undefined as
    | Readonly<{ recordPath: string; markerPath: string }>
    | undefined,
}))

vi.mock("../../../src/project/immutable-artifacts.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/project/immutable-artifacts.js")>()
  return {
    ...actual,
    async writeImmutableProjectJson(
      root: string,
      input: unknown,
      value: unknown,
      options?: Readonly<{ parent?: "ensure" | "require_existing" }>,
    ) {
      if (
        typeof input === "string" &&
        dirname(join(root, input)) === publicationRace.immutableParent
      ) {
        publicationRace.immutableParent = undefined
        await rm(dirname(join(root, input)), { recursive: true })
      }
      return actual.writeImmutableProjectJson(root, input, value, options)
    },
  }
})

vi.mock("../../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/artifacts.js")>()
  return {
    ...actual,
    async readProjectFile(...args: Parameters<typeof actual.readProjectFile>) {
      const text = await actual.readProjectFile(...args)
      const [root, input] = args
      const deletion = publicationRace.deleteMarkerAfterRead
      if (typeof input === "string" && input === deletion?.recordPath) {
        publicationRace.deleteMarkerAfterRead = undefined
        await rm(join(root, deletion.markerPath))
      }
      return text
    },
    async atomicWriteCanonicalJson(options: Parameters<typeof actual.atomicWriteCanonicalJson>[0]) {
      if (options.target === publicationRace.atomicTarget) {
        publicationRace.atomicTarget = undefined
        await rm(dirname(options.target), { recursive: true })
      }
      return actual.atomicWriteCanonicalJson(options)
    },
  }
})

import {
  createLocalRunInventoryPresenceMarker,
  deriveLocalRunInventoryPresencePaths,
} from "../../../src/application/live-execution/inventory-presence.js"
import { recordLocalObservation } from "../../../src/application/live-execution/observation-store.js"
import { recordLocalResumeReplay } from "../../../src/application/live-execution/resume-replay-store.js"
import {
  type CurrentLocalRunReservation,
  createLocalRunReservation,
  type LocalReceiptObservation,
} from "../../../src/application/live-execution/run-store.js"
import type { LocalTransportWait } from "../../../src/application/live-execution/transport-wait-contracts.js"
import { recordLocalTransportWait } from "../../../src/application/live-execution/transport-wait-store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import { createHistoricalLocalRunReservation } from "./historical-run-artifacts.js"

const RUN_ID = `sha256:${"a".repeat(64)}`
const KEY = new Uint8Array(32).fill(7)
const OTHER_KEY = new Uint8Array(32).fill(8)
const roots = new Set<string>()

afterEach(async () => {
  publicationRace.immutableParent = undefined
  publicationRace.atomicTarget = undefined
  publicationRace.deleteMarkerAfterRead = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("v3 live inventory store publication", () => {
  it.each([
    {
      label: "observation",
      record: (root: string, reservation: unknown) =>
        recordLocalObservation(
          root,
          reservation as CurrentLocalRunReservation,
          observation("legacy-observation"),
          KEY,
        ),
    },
    {
      label: "transport wait",
      record: (root: string, reservation: unknown) =>
        recordLocalTransportWait(
          root,
          reservation as CurrentLocalRunReservation,
          transportWait("legacy-wait", "waiting", 1),
          KEY,
        ),
    },
    {
      label: "resume replay",
      record: (root: string, reservation: unknown) =>
        recordLocalResumeReplay(
          root,
          reservation as CurrentLocalRunReservation,
          "legacy-replay",
          KEY,
        ),
    },
  ])("refuses a legacy reservation through the $label writer", async ({ record }) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-legacy-live-writer-refused-"))
    roots.add(root)
    const reservation = createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      alias: "legacy-live-writer-refused",
      plan_digest: RUN_ID,
      execution_identity_digest: RUN_ID,
      run_id: RUN_ID,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: RUN_ID,
      candidate_snapshot_digest: RUN_ID,
    })

    await expect(record(root, reservation)).rejects.toThrow("goppi.local_run_reservation.v3")
    await expect(lstat(join(root, ".goppi/runs", RUN_ID.slice(7)))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it.each([
    {
      label: "observation",
      inventory: "observations" as const,
      recordName: "attempt-observation.json",
      record: (root: string, reservation: CurrentLocalRunReservation) =>
        recordLocalObservation(root, reservation, observation("attempt-observation"), KEY),
    },
    {
      label: "first transport wait",
      inventory: "transportWaits" as const,
      recordName: "attempt-wait.json",
      record: (root: string, reservation: CurrentLocalRunReservation) =>
        recordLocalTransportWait(
          root,
          reservation,
          transportWait("attempt-wait", "waiting", 1),
          KEY,
        ),
    },
    {
      label: "resume replay",
      inventory: "resumeReplays" as const,
      recordName: "attempt-replay.json",
      record: (root: string, reservation: CurrentLocalRunReservation) =>
        recordLocalResumeReplay(root, reservation, "attempt-replay", KEY),
    },
  ])(
    "refuses a $label when its parent is deleted after marker verification",
    async ({ inventory, recordName, record }) => {
      const { root, reservation } = await initializedLiveInventory("immutable-parent-loss")
      const parent = join(root, deriveLocalRunInventoryPresencePaths(reservation)[inventory])
      publicationRace.immutableParent = parent

      await expect(record(root, reservation)).rejects.toMatchObject({
        code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
      })
      expect(publicationRace.immutableParent).toBeUndefined()
      await expect(lstat(parent)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(lstat(join(parent, recordName))).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it("refuses mutable wait replacement when its parent is deleted after the old record is read", async () => {
    const { root, reservation } = await initializedLiveInventory("mutable-wait-parent-loss")
    const first = transportWait("attempt-wait", "waiting", 1)
    await recordLocalTransportWait(root, reservation, first, KEY)
    const { transportWaits } = deriveLocalRunInventoryPresencePaths(reservation)
    const parent = join(root, transportWaits)
    publicationRace.atomicTarget = await realpath(join(parent, "attempt-wait.json"))

    await expect(
      recordLocalTransportWait(
        root,
        reservation,
        transportWait("attempt-wait", "connected", 2),
        KEY,
      ),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    expect(publicationRace.atomicTarget).toBeUndefined()
    await expect(lstat(parent)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rechecks the marker after reading the old mutable wait and preserves its bytes", async () => {
    const { root, reservation } = await initializedLiveInventory("marker-loss-after-wait-read")
    const first = transportWait("attempt-wait", "waiting", 1)
    await recordLocalTransportWait(root, reservation, first, KEY)
    const paths = deriveLocalRunInventoryPresencePaths(reservation)
    const recordPath = `${paths.transportWaits}/attempt-wait.json`
    const record = join(root, recordPath)
    const oldBytes = await readFile(record, "utf8")
    publicationRace.deleteMarkerAfterRead = { recordPath, markerPath: paths.marker }

    await expect(
      recordLocalTransportWait(
        root,
        reservation,
        transportWait("attempt-wait", "connected", 2),
        KEY,
      ),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    expect(publicationRace.deleteMarkerAfterRead).toBeUndefined()
    expect(await readFile(record, "utf8")).toBe(oldBytes)
    await expect(lstat(join(root, paths.marker))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not write a resume replay when its authenticated marker is invalid", async () => {
    const { root, reservation } = await initializedLiveInventory("invalid-marker", OTHER_KEY)
    const { resumeReplays } = deriveLocalRunInventoryPresencePaths(reservation)
    const record = join(root, resumeReplays, "attempt-replay.json")

    await expect(
      recordLocalResumeReplay(root, reservation, "attempt-replay", KEY),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    await expect(lstat(record)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readdir(join(root, resumeReplays))).resolves.toEqual([])
  })
})

async function initializedLiveInventory(
  label: string,
  markerKey: Uint8Array = KEY,
): Promise<{ root: string; reservation: CurrentLocalRunReservation }> {
  const root = await mkdtemp(join(tmpdir(), `goppi-v3-store-${label}-`))
  roots.add(root)
  const reservation = liveReservation(label)
  const paths = deriveLocalRunInventoryPresencePaths(reservation)
  await Promise.all([
    ensurePrivateProjectDirectory(root, paths.observations),
    ensurePrivateProjectDirectory(root, paths.transportWaits),
    ensurePrivateProjectDirectory(root, paths.resumeReplays),
  ])
  await ensurePrivateProjectDirectory(root, dirname(paths.marker))
  await writeFile(
    join(root, paths.marker),
    `${canonicalJson(createLocalRunInventoryPresenceMarker(reservation, markerKey, null))}\n`,
    { mode: 0o600, flag: "wx" },
  )
  return { root, reservation }
}

function liveReservation(alias: string): CurrentLocalRunReservation {
  return createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    backend: "docker",
    alias,
    plan_digest: RUN_ID,
    execution_identity_digest: RUN_ID,
    run_id: RUN_ID,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: RUN_ID,
    candidate_snapshot_digest: RUN_ID,
    result_contract: {
      schema: "goppi.local_run_result.v4",
      holdout_exposure: "prohibited",
    },
  })
}

function observation(attemptId: string): LocalReceiptObservation {
  return {
    stage: "held_in",
    variant: "candidate",
    case_id: "inventory-presence-case",
    operation: "runner",
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: attemptId,
      request_digest: RUN_ID,
      image_repo_digest: `node@${RUN_ID}`,
      image_id: RUN_ID,
      platform: "linux",
      architecture: "amd64",
      container_id: null,
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: RUN_ID,
      stderr_digest: RUN_ID,
      observed_started_at: "2026-10-28T00:00:00.000Z",
      observed_finished_at: "2026-10-28T00:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
}

function transportWait(
  attemptId: string,
  outcome: LocalTransportWait["outcome"],
  probes: number,
): LocalTransportWait {
  return {
    schema: "goppi.transport_wait.v1",
    attempt_id: attemptId,
    started_at: "2026-10-28T00:00:00.000Z",
    ended_at: `2026-10-28T00:00:${String((probes - 1) * 15).padStart(2, "0")}.000Z`,
    outcome,
    budget_seconds: 60,
    waited_seconds: (probes - 1) * 15,
    probes: Array.from({ length: probes }, (_, index) => ({
      delay_seconds: index === 0 ? 0 : 15,
      connected: outcome === "connected" && index === probes - 1,
      observed_at: `2026-10-28T00:00:${String(index * 15).padStart(2, "0")}.000Z`,
    })),
  }
}
