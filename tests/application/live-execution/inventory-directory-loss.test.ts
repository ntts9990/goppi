import { mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { RunInventoryScanBudget } from "../../../src/application/live-execution/inventory-file-names.js"
import type { ReadProjectFileOptions } from "../../../src/project/artifacts.js"

const directoryLoss = vi.hoisted(() => ({
  relativePath: undefined as string | undefined,
  recordPath: undefined as string | undefined,
  replacementPath: undefined as string | undefined,
}))
const finalCheck = vi.hoisted(() => ({
  directory: undefined as string | undefined,
  recordPath: undefined as string | undefined,
  failure: undefined as "directory" | "time" | undefined,
  scanBudget: undefined as { deadline: number } | undefined,
  events: [] as string[],
}))

vi.mock("../../../src/application/live-execution/inventory-presence.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../src/application/live-execution/inventory-presence.js")
    >()
  return {
    ...actual,
    async assertObservedLocalRunInventoryDirectory(
      observed: Parameters<typeof actual.assertObservedLocalRunInventoryDirectory>[0],
      directory: string,
    ) {
      if (directory === finalCheck.directory) {
        finalCheck.events.push("final-check")
        if (finalCheck.failure === "directory")
          throw new actual.LocalRunInventoryDirectoryUnavailableError()
        if (finalCheck.failure === "time" && finalCheck.scanBudget !== undefined)
          finalCheck.scanBudget.deadline = -1
      }
      return actual.assertObservedLocalRunInventoryDirectory(observed, directory)
    },
  }
})

vi.mock("../../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/project/artifacts.js")>()
  const removeDirectory = async (path: string | undefined, input: unknown) => {
    if (path === undefined || input !== directoryLoss.relativePath) return
    directoryLoss.relativePath = undefined
    await rm(path, { recursive: true })
  }
  const replaceDirectory = async (path: string | undefined, input: unknown) => {
    if (path === undefined || input !== directoryLoss.replacementPath) return
    directoryLoss.replacementPath = undefined
    await rename(path, `${path}.previous`)
    await mkdir(path, { mode: 0o700 })
  }
  return {
    ...actual,
    async resolveOptionalProjectDirectoryPath(root: string, input: unknown) {
      const resolved = await actual.resolveOptionalProjectDirectoryPath(root, input)
      await removeDirectory(resolved, input)
      await replaceDirectory(resolved, input)
      return resolved
    },
    async resolveOptionalProjectDirectoryWithIdentity(root: string, input: unknown) {
      const resolved = await actual.resolveOptionalProjectDirectoryWithIdentity(root, input)
      await removeDirectory(resolved?.path, input)
      await replaceDirectory(resolved?.path, input)
      return resolved
    },
    async readProjectFile(root: string, input: unknown, options?: ReadProjectFileOptions) {
      if (typeof input === "string" && input === directoryLoss.recordPath) {
        directoryLoss.recordPath = undefined
        await rm(join(root, input))
      }
      const text = await actual.readProjectFile(root, input, options)
      if (input === finalCheck.recordPath) finalCheck.events.push("record-read")
      return text
    },
  }
})

import { verifyLocalRunInventoryPresence } from "../../../src/application/live-execution/inventory-presence.js"
import {
  loadLocalObservations,
  readLocalObservation,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import {
  loadLocalResumeReplays,
  recordLocalResumeReplay,
} from "../../../src/application/live-execution/resume-replay-store.js"
import { loadLocalRunInventories } from "../../../src/application/live-execution/run-inventories.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import {
  loadLocalTransportWaits,
  recordLocalTransportWait,
} from "../../../src/application/live-execution/transport-wait-store.js"
import {
  ensurePrivateProjectDirectory,
  resolveProjectDirectoryPath,
} from "../../../src/project/artifacts.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"

const RUN_ID = `sha256:${"a".repeat(64)}`
const KEY = new Uint8Array(32).fill(7)
const RESERVATION = createLocalRunReservation({
  schema: "goppi.local_run_reservation.v3",
  backend: "docker",
  alias: "inventory-directory-loss",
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
const roots = new Set<string>()

afterEach(async () => {
  directoryLoss.relativePath = undefined
  directoryLoss.recordPath = undefined
  directoryLoss.replacementPath = undefined
  finalCheck.directory = undefined
  finalCheck.recordPath = undefined
  finalCheck.failure = undefined
  finalCheck.scanBudget = undefined
  finalCheck.events.length = 0
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("live inventory directory lookup", () => {
  it("returns empty inventories when their directories are initially absent", async () => {
    const root = await temporaryRoot("initially-absent")

    await expect(loadLocalObservations(root, RUN_ID, KEY)).resolves.toEqual([])
    await expect(loadLocalTransportWaits(root, RUN_ID, KEY)).resolves.toEqual([])
    await expect(loadLocalResumeReplays(root, RUN_ID, KEY)).resolves.toEqual([])
  })

  it.each([
    ["Docker observations", "docker-observations", loadLocalObservations],
    [
      "native observations",
      "native-observations",
      (root: string, runId: string, key: Uint8Array) =>
        loadLocalObservations(root, runId, key, "native"),
    ],
    ["transport waits", "transport-waits", loadLocalTransportWaits],
    ["resume replays", "resume-replays", loadLocalResumeReplays],
  ] as const)(
    "propagates %s directory loss after a positive lookup",
    async (_label, child, load) => {
      const root = await temporaryRoot("lost-after-lookup")
      const relative = `.goppi/runs/${RUN_ID.slice(7)}/${child}`
      await ensurePrivateProjectDirectory(root, relative)
      await resolveProjectDirectoryPath(root, relative)
      directoryLoss.relativePath = relative

      await expect(load(root, RUN_ID, KEY)).rejects.toMatchObject({ code: "PATH_INVALID" })
    },
  )

  it.each([
    {
      label: "Docker observations",
      child: "docker-observations",
      record: (root: string) =>
        recordLocalObservation(root, RESERVATION, observation("attempt-observation"), KEY),
    },
    {
      label: "transport waits",
      child: "transport-waits",
      record: (root: string) =>
        recordLocalTransportWait(root, RESERVATION, transportWait("attempt-wait"), KEY),
    },
    {
      label: "resume replays",
      child: "resume-replays",
      record: (root: string) => recordLocalResumeReplay(root, RESERVATION, "attempt-replay", KEY),
    },
  ])("rejects populated $label replaced by an empty directory after lookup", async (fixture) => {
    const root = await temporaryRoot("replaced-after-lookup")
    await reserveLocalRun(root, RESERVATION, KEY, null)
    await fixture.record(root)
    directoryLoss.replacementPath = `.goppi/runs/${RUN_ID.slice(7)}/${fixture.child}`

    await expect(loadLocalRunInventories(root, RESERVATION, KEY)).rejects.toMatchObject({
      code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
    })
  })

  it("rejects a native observation directory replaced after lookup", async () => {
    const root = await temporaryRoot("native-replaced-after-lookup")
    const relative = `.goppi/runs/${RUN_ID.slice(7)}/native-observations`
    await ensurePrivateProjectDirectory(root, relative)
    directoryLoss.replacementPath = relative

    await expect(loadLocalObservations(root, RUN_ID, KEY, "native")).rejects.toMatchObject({
      code: "PATH_INVALID",
    })
  })

  it("rejects a replaced inventory before giving resultless-run resume guidance", async () => {
    const root = await temporaryRoot("presence-replaced-after-lookup")
    await reserveLocalRun(root, RESERVATION, KEY, null)
    directoryLoss.replacementPath = `.goppi/runs/${RUN_ID.slice(7)}/docker-observations`

    await expect(verifyLocalRunInventoryPresence(root, RESERVATION, KEY)).rejects.toMatchObject({
      code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
    })
  })

  it("rejects a replaced inventory before treating an exact attempt as not started", async () => {
    const root = await temporaryRoot("exact-replaced-after-lookup")
    await reserveLocalRun(root, RESERVATION, KEY, null)
    await recordLocalObservation(root, RESERVATION, observation("attempt-observation"), KEY)
    directoryLoss.replacementPath = `.goppi/runs/${RUN_ID.slice(7)}/docker-observations`

    await expect(
      readLocalObservation(root, RESERVATION, "attempt-observation", KEY, {
        remainingBytes: 512 * 1024,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
  })

  it("rejects publishing into a replacement inventory after observing the original", async () => {
    const root = await temporaryRoot("publication-replaced-after-lookup")
    await reserveLocalRun(root, RESERVATION, KEY, null)
    await recordLocalObservation(root, RESERVATION, observation("attempt-original"), KEY)
    directoryLoss.replacementPath = `.goppi/runs/${RUN_ID.slice(7)}/docker-observations`

    await expect(
      recordLocalObservation(root, RESERVATION, observation("attempt-replacement"), KEY),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    expect(directoryLoss.replacementPath).toBeUndefined()
  })

  it.each([
    {
      label: "observation",
      recordPath: `.goppi/runs/${RUN_ID.slice(7)}/docker-observations/attempt-observation.json`,
      record: (root: string) =>
        recordLocalObservation(root, RESERVATION, observation("attempt-observation"), KEY),
      load: (root: string) => loadLocalObservations(root, RUN_ID, KEY),
      failure: { message: "LOCAL_OBSERVATION_IDENTITY_MISMATCH" },
    },
    {
      label: "transport wait",
      recordPath: `.goppi/runs/${RUN_ID.slice(7)}/transport-waits/attempt-wait.json`,
      record: (root: string) =>
        recordLocalTransportWait(root, RESERVATION, transportWait("attempt-wait"), KEY),
      load: (root: string) => loadLocalTransportWaits(root, RUN_ID, KEY),
      failure: { message: "LOCAL_TRANSPORT_WAIT_IDENTITY_MISMATCH" },
    },
    {
      label: "resume replay",
      recordPath: `.goppi/runs/${RUN_ID.slice(7)}/resume-replays/attempt-replay.json`,
      record: (root: string) => recordLocalResumeReplay(root, RESERVATION, "attempt-replay", KEY),
      load: (root: string) => loadLocalResumeReplays(root, RUN_ID, KEY),
      failure: { code: "ENOENT" },
    },
  ])("rejects the inventory when an enumerated $label record disappears", async (fixture) => {
    const root = await temporaryRoot(`lost-${fixture.label.replaceAll(" ", "-")}`)
    await reserveLocalRun(root, RESERVATION, KEY, null)
    await fixture.record(root)
    directoryLoss.recordPath = fixture.recordPath

    await expect(fixture.load(root)).rejects.toMatchObject(fixture.failure)
  })

  const finalCheckCases = [
    {
      label: "observation",
      child: "docker-observations",
      recordPath: `.goppi/runs/${RUN_ID.slice(7)}/docker-observations/attempt-observation.json`,
      record: (root: string) =>
        recordLocalObservation(root, RESERVATION, observation("attempt-observation"), KEY),
      load: (root: string, scanBudget: RunInventoryScanBudget) =>
        loadLocalObservations(root, RUN_ID, KEY, "docker", { scanBudget }),
      timeLimit: "LOCAL_OBSERVATION_TIME_LIMIT",
    },
    {
      label: "transport wait",
      child: "transport-waits",
      recordPath: `.goppi/runs/${RUN_ID.slice(7)}/transport-waits/attempt-wait.json`,
      record: (root: string) =>
        recordLocalTransportWait(root, RESERVATION, transportWait("attempt-wait"), KEY),
      load: (root: string, scanBudget: RunInventoryScanBudget) =>
        loadLocalTransportWaits(root, RUN_ID, KEY, { scanBudget }),
      timeLimit: "LOCAL_TRANSPORT_WAIT_TIME_LIMIT",
    },
    {
      label: "resume replay",
      child: "resume-replays",
      recordPath: `.goppi/runs/${RUN_ID.slice(7)}/resume-replays/attempt-replay.json`,
      record: (root: string) => recordLocalResumeReplay(root, RESERVATION, "attempt-replay", KEY),
      load: (root: string, scanBudget: RunInventoryScanBudget) =>
        loadLocalResumeReplays(root, RUN_ID, KEY, { scanBudget }),
      timeLimit: "LOCAL_RESUME_REPLAY_TIME_LIMIT",
    },
  ]

  it.each(finalCheckCases)(
    "rejects $label directory loss at the final check after reading a record",
    async (fixture) => {
      const root = await temporaryRoot(`final-${fixture.label.replaceAll(" ", "-")}`)
      await reserveLocalRun(root, RESERVATION, KEY, null)
      await fixture.record(root)
      finalCheck.directory = `.goppi/runs/${RUN_ID.slice(7)}/${fixture.child}`
      finalCheck.recordPath = fixture.recordPath
      finalCheck.failure = "directory"

      await expect(
        fixture.load(root, { remainingEntries: 10, deadline: Infinity }),
      ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_DIRECTORY_UNAVAILABLE" })
      expect(finalCheck.events).toEqual(["record-read", "final-check"])

      finalCheck.events.length = 0
      await expect(loadLocalRunInventories(root, RESERVATION, KEY)).rejects.toMatchObject({
        code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
      })
      expect(finalCheck.events).toEqual(["record-read", "final-check"])
    },
  )

  it.each(finalCheckCases)(
    "rejects $label when the scan budget expires during the final check",
    async (fixture) => {
      const root = await temporaryRoot(`final-time-${fixture.label.replaceAll(" ", "-")}`)
      await reserveLocalRun(root, RESERVATION, KEY, null)
      await fixture.record(root)
      const scanBudget = { remainingEntries: 10, deadline: Infinity }
      finalCheck.directory = `.goppi/runs/${RUN_ID.slice(7)}/${fixture.child}`
      finalCheck.recordPath = fixture.recordPath
      finalCheck.failure = "time"
      finalCheck.scanBudget = scanBudget

      await expect(fixture.load(root, scanBudget)).rejects.toMatchObject({
        code: fixture.timeLimit,
      })
      expect(finalCheck.events).toEqual(["record-read", "final-check"])
    },
  )
})

function observation(attemptId: string) {
  return {
    stage: "held_in" as const,
    variant: "candidate" as const,
    case_id: "inventory-loss-case",
    operation: "runner" as const,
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

function transportWait(attemptId: string) {
  return {
    schema: "goppi.transport_wait.v1" as const,
    attempt_id: attemptId,
    started_at: "2026-10-28T00:00:00.000Z",
    ended_at: "2026-10-28T00:00:01.000Z",
    outcome: "connected" as const,
    budget_seconds: 10,
    waited_seconds: 1,
    probes: [
      {
        delay_seconds: 0,
        connected: true,
        observed_at: "2026-10-28T00:00:01.000Z",
      },
    ],
  }
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-live-inventory-${label}-`))
  roots.add(root)
  return root
}
