import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const directoryLoss = vi.hoisted(() => ({ relativePath: undefined as string | undefined }))

vi.mock("../../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/artifacts.js")>()
  return {
    ...actual,
    async resolveOptionalProjectDirectoryWithIdentity(root: string, input: unknown) {
      const resolved = await actual.resolveOptionalProjectDirectoryWithIdentity(root, input)
      if (resolved !== undefined && input === directoryLoss.relativePath) {
        directoryLoss.relativePath = undefined
        await rm(resolved.path, { recursive: true })
      }
      return resolved
    },
  }
})

import {
  createLocalRunInventoryPresenceMarker,
  deriveLocalRunInventoryPresencePaths,
} from "../../../src/application/live-execution/inventory-presence.js"
import { recordLocalObservation } from "../../../src/application/live-execution/observation-store.js"
import * as runInventories from "../../../src/application/live-execution/run-inventories.js"
import {
  createLocalRunReservation,
  type LocalRunReservation,
} from "../../../src/application/live-execution/run-store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import type { ApprovedEvalsetBundle } from "../../../src/evalset/storage.js"
import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"
import { sealNativeProcessReceipt } from "../../../src/runtime/native-contracts.js"
import { createNativeAttemptStore } from "../../../src/runtime/native-store.js"

const KEY = Buffer.alloc(32, 0x11)
const RUN_ID = `sha256:${"1".repeat(64)}`
const reservation = presenceReservation()

const roots: string[] = []

afterEach(async () => {
  directoryLoss.relativePath = undefined
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("planned local run inventory capacity", () => {
  it("accepts the exact 10,000-entry boundary across separately counted stages and two arms", () => {
    expect(() =>
      runInventories.assertPlannedRunInventoryCapacity({
        stageCaseCounts: { same_batch: 1_250, held_in: 1_250, held_out: 2_500 },
        repeats: 1,
        reachableStages: ["same_batch", "held_in", "held_out"],
      }),
    ).not.toThrow()
  })

  it("rejects a separately summed plan above 10,000 entries", () => {
    expect(() =>
      runInventories.assertPlannedRunInventoryCapacity({
        stageCaseCounts: { same_batch: 2_500, held_in: 2_500, held_out: 1 },
        repeats: 1,
        reachableStages: ["same_batch", "held_in", "held_out"],
      }),
    ).toThrow("LOCAL_RUN_INVENTORY_PLAN_LIMIT")
  })

  it("counts only stages reachable before a native pause", () => {
    const input = {
      stageCaseCounts: { same_batch: 2_500, held_in: 2_500, held_out: 1 },
      repeats: 1,
    }

    expect(() =>
      runInventories.assertPlannedRunInventoryCapacity({
        ...input,
        reachableStages: ["same_batch"],
      }),
    ).not.toThrow()
    expect(() =>
      runInventories.assertPlannedRunInventoryCapacity({
        ...input,
        reachableStages: ["same_batch", "held_in", "held_out"],
      }),
    ).toThrow("LOCAL_RUN_INVENTORY_PLAN_LIMIT")
  })
})

describe("required local run inventories", () => {
  it("accepts the exact native v2 repeat runner identity and rejects a one-nibble mismatch", async () => {
    const repeatRunId = "sha256:9d6a82dd62db2c839cb3f7c83ab40a3c61241fea3d38f83b62b024364bcf11b8"
    const attemptId = "7fe2c6cbed59a3847aaf115a0a0706b2f86dfac4c346b3b5f7a7dda9d1fed3c9"
    const wrongAttemptId = `6${attemptId.slice(1)}`
    const approved = {
      partition: { assignments: [{ case_id: "case-1", split: "explore" }] },
    } as unknown as ApprovedEvalsetBundle
    const observe = async (observedAttemptId: string) => {
      const root = await initializedInventory()
      const nativeStore = await createNativeAttemptStore(root)
      await nativeStore.reserve({
        attempt_id: attemptId,
        request_digest: RUN_ID,
        executable_digest: RUN_ID,
        executable_source: "private_content_snapshot",
        profile_identity_digest: RUN_ID,
        snapshot_digest: RUN_ID,
      })
      await recordLocalObservation(
        root,
        reservation,
        {
          schema: "goppi.local_process_observation.v2",
          stage: "same_batch",
          variant: "candidate",
          case_id: "case-1",
          operation: "runner",
          repeat_index: 1,
          repeat_run_id: repeatRunId,
          receipt: sealNativeProcessReceipt({
            schema: "goppi.native_process_receipt.v1",
            executable_source: "private_content_snapshot",
            backend: "native",
            evidence_class: "trusted_local_operator_observation",
            attempt_id: observedAttemptId,
            request_digest: RUN_ID,
            executable_digest: RUN_ID,
            profile_identity_digest: RUN_ID,
            snapshot_digest: RUN_ID,
            platform: "linux",
            architecture: "amd64",
            process_instance_id: null,
            observed_pid: null,
            observed_pgid: null,
            observed_start_token: null,
            termination_reason: "completed",
            exit_code: 0,
            exit_signal: null,
            output_available: true,
            stdout: { bytes: 0, digest: RUN_ID, truncated: false },
            stderr: { bytes: 0, digest: RUN_ID, truncated: false },
            observed_started_at: "2026-11-09T00:00:00.000Z",
            observed_finished_at: "2026-11-09T00:00:01.000Z",
            duration_ms: 1_000,
          }),
        },
        KEY,
      )
      const inventories = await runInventories.loadLocalRunInventories(root, reservation, KEY)
      return {
        projectRoot: root,
        backend: "native" as const,
        runId: RUN_ID,
        stage: "same_batch" as const,
        stageInputDigest: `sha256:${"2".repeat(64)}`,
        approved,
        repeatCount: 2,
        observationsByAttempt: new Map(
          inventories.observations.map((observation) => [
            observation.receipt.attempt_id,
            observation,
          ]),
        ),
        deadline: performance.now() + 30_000,
        blockUnaccountedSpend: true,
      }
    }

    await expect(
      runInventories.assertRunnerObservationClosure({
        ...(await observe(attemptId)),
        audit: { remainingEntries: 4 },
      }),
    ).resolves.toBeUndefined()
    await expect(
      runInventories.assertRunnerObservationClosure({
        ...(await observe(wrongAttemptId)),
        audit: { remainingEntries: 4 },
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
  })

  it("refuses an exhausted runner audit allowance before probing paths", async () => {
    const root = await initializedInventory()
    const approved = {
      partition: { assignments: [{ case_id: "case-1", split: "explore" }] },
    } as unknown as ApprovedEvalsetBundle
    const input = {
      projectRoot: root,
      backend: "docker" as const,
      runId: RUN_ID,
      stage: "same_batch" as const,
      stageInputDigest: RUN_ID,
      approved,
      repeatCount: 1,
      observationsByAttempt: new Map(),
      deadline: performance.now() + 30_000,
      blockUnaccountedSpend: true,
    }
    const insufficient = { remainingEntries: 1 }
    await expect(
      runInventories.assertRunnerObservationClosure({ ...input, audit: insufficient }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    expect(insufficient.remainingEntries).toBe(1)

    const exact = { remainingEntries: 2 }
    await expect(
      runInventories.assertRunnerObservationClosure({ ...input, audit: exact }),
    ).resolves.toBeUndefined()
    expect(exact.remainingEntries).toBe(0)
  })

  it("loads an intentionally empty authenticated inventory and shares the read budget", async () => {
    const root = await initializedInventory()
    const markerText = `${canonicalJson(createLocalRunInventoryPresenceMarker(reservation, KEY, null))}\n`
    const budget = { remainingBytes: 4 * 1024 }

    await expect(
      runInventories.loadLocalRunInventories(root, reservation, KEY, budget),
    ).resolves.toEqual({
      observations: [],
      transportWaits: [],
      resumeReplays: [],
    })
    expect(budget.remainingBytes).toBe(4 * 1024 - Buffer.byteLength(markerText, "utf8"))
  })

  it("classifies aggregate byte and single-record limits without losing the original inventory", async () => {
    const root = await initializedInventory()
    const marker = `${canonicalJson(createLocalRunInventoryPresenceMarker(reservation, KEY, null))}\n`
    const insufficient = { remainingBytes: Buffer.byteLength(marker, "utf8") - 1 }
    await expect(
      runInventories.loadLocalRunInventories(root, reservation, KEY, insufficient),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_BYTE_LIMIT" })
    expect(insufficient.remainingBytes).toBe(Buffer.byteLength(marker, "utf8") - 1)

    const { observations } = deriveLocalRunInventoryPresencePaths(reservation)
    const oversized = join(root, observations, "attempt-oversized.json")
    await writeFile(oversized, Buffer.alloc(256 * 1024 + 1, 0x20), { mode: 0o600 })
    await expect(
      runInventories.loadLocalRunInventories(root, reservation, KEY),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_RECORD_TOO_LARGE" })
  })

  it.each(["observations", "transportWaits", "resumeReplays"] as const)(
    "rejects %s directory loss after marker verification and positive lookup",
    async (inventory) => {
      const root = await initializedInventory()
      const paths = deriveLocalRunInventoryPresencePaths(reservation)
      directoryLoss.relativePath = paths[inventory]

      await expect(runInventories.loadLocalRunInventories(root, reservation, KEY)).rejects.toEqual(
        expect.objectContaining({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" }),
      )
    },
  )

  it("does not collapse corrupt record content into a presence error", async () => {
    const root = await initializedInventory()
    const { observations } = deriveLocalRunInventoryPresencePaths(reservation)
    await writeFile(join(root, observations, "corrupt.json"), "{\n", { mode: 0o600 })

    await expect(
      runInventories.loadLocalRunInventories(root, reservation, KEY),
    ).rejects.toBeInstanceOf(SyntaxError)
  })
})

async function initializedInventory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-run-inventories-"))
  roots.push(root)
  const paths = deriveLocalRunInventoryPresencePaths(reservation)
  await Promise.all([
    ensurePrivateProjectDirectory(root, paths.observations),
    ensurePrivateProjectDirectory(root, paths.transportWaits),
    ensurePrivateProjectDirectory(root, paths.resumeReplays),
  ])
  await ensurePrivateProjectDirectory(root, dirname(paths.marker))
  await writeFile(
    join(root, paths.marker),
    `${canonicalJson(createLocalRunInventoryPresenceMarker(reservation, KEY, null))}\n`,
    { mode: 0o600, flag: "wx" },
  )
  return root
}

function presenceReservation(): Extract<
  LocalRunReservation,
  { schema: "goppi.local_run_reservation.v3" }
> {
  const created = createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    backend: "native",
    alias: "inventory-reader",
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
  if (created.schema !== "goppi.local_run_reservation.v3")
    throw new Error("expected v3 reservation fixture")
  return created
}
