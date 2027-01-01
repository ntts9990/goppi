import { createHash, createHmac } from "node:crypto"
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { runManualCycle } from "../../../src/application/cycle/service.js"
import {
  ObservedUsageSchema,
  ProviderOutageSchema,
  UnknownAttemptCostSchema,
} from "../../../src/application/live-execution/attempt-accounting-contracts.js"
import { deriveLocalRunInventoryPresencePaths } from "../../../src/application/live-execution/inventory-presence.js"
import {
  authenticatePairedTrajectoryAdmission,
  createPairedTrajectoryAdmission,
} from "../../../src/application/live-execution/paired-trajectory-store.js"
import {
  calculateLocalRunReservationCoreDigest,
  calculateLocalRunResultAuthenticationTag,
  createLocalRunReservation,
  LocalReceiptObservationV1Schema,
  LocalReceiptObservationV2Schema,
  type LocalRunReservation,
  LocalRunResultSchema,
  loadLocalRunReservation,
  loadLocalRunResult,
  reserveLocalRun,
  storeLocalRunResult,
} from "../../../src/application/live-execution/run-store.js"
import {
  LocalTransportWaitSchema,
  validateTransportWaitBindings,
} from "../../../src/application/live-execution/transport-wait-contracts.js"
import {
  calculatePairedTrajectoryPolicyDigest,
  createPairedTrajectoryRetentionPolicy,
} from "../../../src/binding/paired-trajectory.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { DocumentVersionError } from "../../../src/measurement/document-version.js"
import * as immutableArtifacts from "../../../src/project/immutable-artifacts.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"
import { calculateManualCycleResultDigest } from "../../../src/report/contracts.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import { createFixture } from "../cycle-fixtures.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
  writeRemovedLocalRunResultFixture,
} from "./historical-run-artifacts.js"
import {
  fixtureAuthoring,
  fixtureRunId,
  runFixtureCycle,
  storeFixturePlan,
} from "./stored-run-fixtures.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const KEY = new Uint8Array(32).fill(7)

const OBSERVED_USAGE = {
  input_tokens: 11,
  output_tokens: 7,
  total_tokens: 18,
  pi_reported_cost_usd: 0.25,
  cache_tokens: { read: 3, write: 2 },
} as const
const UNKNOWN_ATTEMPT_COST = {
  kind: "transport_error",
  error_message: "Connection error.",
  completed_assistant_messages: 0,
  lower_bound: {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    pi_reported_cost_usd: 0,
  },
} as const
const PROVIDER_OUTAGE = {
  error_message: "Provider connection ended.",
  completed_assistant_messages: 1,
} as const

function reservation(runId: string, alias = "demo-1", planDigest = DIGEST) {
  return createHistoricalLocalRunReservation({
    schema: "goppi.local_run_reservation.v1",
    alias,
    plan_digest: planDigest,
    execution_identity_digest: DIGEST,
    run_id: runId,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
  })
}

describe("immutable local run aliases and authenticated result views", () => {
  it("atomically publishes one complete admitted v2 reservation for identical contenders", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-run-admission-race-"))
    try {
      const admitted = admittedReservation("admitted-race")
      if (admitted.schema !== "goppi.local_run_reservation.v2")
        throw new Error("expected admitted fixture")
      const results = await Promise.all([
        publishHistoricalLocalRunReservation(root, admitted),
        publishHistoricalLocalRunReservation(root, admitted),
      ])
      expect(results.map(({ publication }) => publication).sort()).toEqual(["created", "existing"])
      for (const { reservation: stored } of results) {
        expect(stored).toEqual(admitted)
        if (stored.schema !== "goppi.local_run_reservation.v2")
          throw new Error("expected admitted reservation")
        expect(authenticatePairedTrajectoryAdmission(stored.trajectory_admission, KEY)).toEqual(
          admitted.trajectory_admission,
        )
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps a v1 winner capture-disabled and refuses a later incompatible v2", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-run-v1-winner-"))
    try {
      const legacy = reservation(DIGEST, "legacy-winner")
      await publishHistoricalLocalRunReservation(root, legacy)
      await expect(
        publishHistoricalLocalRunReservation(root, admittedReservation("legacy-winner")),
      ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
      const loaded = await loadLocalRunReservation(root, "legacy-winner")
      expect(loaded).toEqual(legacy)
      expect(loaded.schema).toBe("goppi.local_run_reservation.v1")
      expect(loaded).not.toHaveProperty("trajectory_admission")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps an alias bound to its exact execution identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-run-alias-"))
    try {
      const first = reservation(DIGEST)
      expect(await publishHistoricalLocalRunReservation(root, first)).toEqual({
        reservation: first,
        publication: "created",
      })
      expect(await publishHistoricalLocalRunReservation(root, first)).toEqual({
        reservation: first,
        publication: "existing",
      })
      expect(await loadLocalRunReservation(root, "demo-1")).toEqual(first)
      await expect(
        publishHistoricalLocalRunReservation(
          root,
          reservation(DIGEST, "demo-1", `sha256:${"c".repeat(64)}`),
        ),
      ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
      expect(
        await publishHistoricalLocalRunReservation(root, reservation(DIGEST, "demo-2")),
      ).toMatchObject({
        reservation: { alias: "demo-2" },
        publication: "created",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("rerenders from authenticated stored data and detects tampering or wrong keys", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-run-view-"))
    try {
      const { plan, cycle } = await historicalRun(root, 1)
      const { reservation: reserved } = await publishHistoricalLocalRunReservation(
        root,
        reservation(cycle.run_id, "demo-1", plan.content_digest),
      )
      const stored = await publishHistoricalLocalRunResult(
        root,
        {
          schema: "goppi.local_run_result.v1",
          reservation: reserved,
          cycle,
          profile: "synthetic_conformance",
          observations: [],
        },
        KEY,
      )
      expect(await loadLocalRunResult(root, reserved.alias, KEY)).toEqual(stored)
      await expect(loadLocalRunResult(root, reserved.alias, new Uint8Array(32))).rejects.toThrow(
        "LOCAL_RUN_AUTHENTICATION_FAILED",
      )
      const path = join(root, `.goppi/runs/${cycle.run_id.slice(7)}/local-result.json`)
      const bytes = await readFile(path, "utf8")
      await writeFile(path, bytes.replace('"synthetic_conformance"', '"pi_0_84_4"'))
      await expect(loadLocalRunResult(root, reserved.alias, KEY)).rejects.toThrow(
        "LOCAL_RUN_AUTHENTICATION_FAILED",
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["no stages", false],
    ["only same-batch evidence", true],
  ])("refuses a completed screened result with %s", async (_label, includeSameBatch) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-run-impossible-complete-"))
    try {
      const fixture = createFixture(root)
      const paused = await runManualCycle(
        { ...fixture.input, pause_after_stage: "same_batch" },
        fixture.ports,
      )
      const payload = {
        ...paused,
        status: "completed" as const,
        classification: "screened" as const,
        lifecycle_state: "screened" as const,
        stage_artifacts: includeSameBatch ? paused.stage_artifacts : [],
      }
      const { content_digest: _digest, next_stage: _nextStage, ...cycleWithoutDigest } = payload
      const cycle = {
        ...cycleWithoutDigest,
        content_digest: calculateManualCycleResultDigest(cycleWithoutDigest),
      }
      const { reservation: reserved } = await publishHistoricalLocalRunReservation(
        root,
        reservation(cycle.run_id, `impossible-${includeSameBatch ? "same-batch" : "empty"}`),
      )

      await expect(
        publishHistoricalLocalRunResult(
          root,
          {
            schema: "goppi.local_run_result.v1",
            reservation: reserved,
            cycle,
            profile: "synthetic_conformance",
            observations: [],
          },
          KEY,
        ),
      ).rejects.toThrow(
        "completed local run must be confirmed with the complete evaluated stage sequence",
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("historical local run compatibility goldens", () => {
  it.each(["v1", "v2"] as const)(
    "refuses historical reservation %s through product writers",
    async (version) => {
      const root = await mkdtemp(join(tmpdir(), `goppi-historical-reservation-${version}-refused-`))
      try {
        const historical =
          version === "v1"
            ? reservation(DIGEST, `refused-${version}`)
            : admittedReservation(`refused-${version}`)
        const { content_digest: _contentDigest, ...payload } = historical
        expect(() => createLocalRunReservation(payload)).toThrow()
        await expect(reserveLocalRun(root, historical, KEY, null)).rejects.toThrow()
        await expect(
          readFile(join(root, ".goppi/runs/by-alias", `${historical.alias}.json`)),
        ).rejects.toMatchObject({ code: "ENOENT" })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it.each([1, 2, 3] as const)(
    "refuses historical result v%s through the product writer",
    async (version) => {
      const root = await mkdtemp(join(tmpdir(), `goppi-historical-result-v${version}-refused-`))
      try {
        const cycle = await historicalCycle(root, version === 2 ? 2 : 1, version === 3)
        const reserved = reservation(cycle.run_id, `refused-result-v${version}`)
        await publishHistoricalLocalRunReservation(root, reserved)
        await expect(
          storeLocalRunResult(
            root,
            {
              schema: `goppi.local_run_result.v${version}`,
              reservation: reserved,
              cycle,
              profile: "synthetic_conformance",
              observations: [],
              ...(version === 3 ? { holdout_exposure: { status: "not_reached" } } : {}),
            },
            KEY,
          ),
        ).rejects.toThrow()
        await expect(
          readFile(join(root, ".goppi/runs", cycle.run_id.slice(7), "local-result.json")),
        ).rejects.toMatchObject({ code: "ENOENT" })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("keeps reservation v1/v2 canonical bytes and content digests unchanged", () => {
    const v1 = reservation(DIGEST, "golden-v1")
    const v2 = admittedReservation("golden-v2")

    expect(canonicalBytes(v1)).toEqual({
      byteLength: 720,
      sha256: "sha256:7ec405b4a25eb1c6b8f34c9dca7109276d47513d5dd3ae72771a99c267c1ac1e",
    })
    expect(v1.content_digest).toBe(
      "sha256:dad81a41115510390971320e5e34ccbb0d97893e99359095c68c456ce25cc053",
    )
    expect(canonicalBytes(v2)).toEqual({
      byteLength: 1_769,
      sha256: "sha256:e94145b37679d83f4a2e49519e7561c348bbe37ccd7c47dc6ce591444cc7a14b",
    })
    expect(v2.content_digest).toBe(
      "sha256:bdf76a534b4550419e4d909488e87a7a79ee5c7d2454f5698893828bedc2960c",
    )
    expect(calculateLocalRunReservationCoreDigest(v1)).toBe(
      "sha256:12ebd2966ac6ca968b7a6be4648ab56b695777f0cd04aae3a66dc34c541c54b6",
    )
    expect(calculateLocalRunReservationCoreDigest(v2)).toBe(
      "sha256:27d581fd72d3ddeb8a412f6f169ffee97373b5bba755e27742c0e375f3f0da76",
    )
  })

  it("separates native and Docker v3 core digests without changing the historical domain", () => {
    const docker = presenceReservation(DIGEST, "v3-core-golden", "prohibited")
    const native = presenceReservation(DIGEST, "v3-core-golden", "prohibited", "native")
    const historicalCore = {
      alias: "v3-core-golden",
      plan_digest: DIGEST,
      execution_identity_digest: DIGEST,
      run_id: DIGEST,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: DIGEST,
      candidate_snapshot_digest: DIGEST,
    }
    const dockerDigest = calculateLocalRunReservationCoreDigest(docker)
    const nativeDigest = calculateLocalRunReservationCoreDigest(native)

    expect(dockerDigest).toBe(
      "sha256:154e81f04fa82e4d9154a682c828e70ad99c82886d7958f02c78a270e6f1df13",
    )
    expect(nativeDigest).toBe(
      "sha256:c94b06b63dfd4d426d9f8dc5a4bb3735ab109d60edcda2cb303668f1a92f0ef5",
    )
    expect(dockerDigest).not.toBe(nativeDigest)
    expect(dockerDigest).toBe(calculateLocalRunReservationCoreDigest(historicalCore))
    expect(nativeDigest).toBe(
      calculateLocalRunReservationCoreDigest({ ...historicalCore, backend: "native" }),
    )
  })

  it("refuses removed result v1/v2/v3 on load with VERSION_NOT_READ and guidance", async () => {
    for (const schema of [
      "goppi.local_run_result.v1",
      "goppi.local_run_result.v2",
      "goppi.local_run_result.v3",
    ] as const) {
      const version = schema.endsWith("v2") ? 2 : 1
      const root = await mkdtemp(join(tmpdir(), `goppi-${schema.slice(-2)}-refused-`))
      try {
        const cycle = await historicalCycle(root, version, schema === "goppi.local_run_result.v3")
        const reserved = reservation(cycle.run_id, `removed-result-${schema.slice(-2)}`)
        await publishHistoricalLocalRunReservation(root, reserved)
        await writeRemovedLocalRunResultFixture(
          root,
          {
            schema,
            reservation: reserved,
            cycle,
            profile: "synthetic_conformance",
            observations: [],
            ...(schema === "goppi.local_run_result.v3"
              ? { holdout_exposure: { status: "not_reached" as const } }
              : {}),
          },
          KEY,
        )
        await expect(loadLocalRunResult(root, reserved.alias, KEY)).rejects.toMatchObject({
          name: DocumentVersionError.name,
          code: "VERSION_NOT_READ",
          version: schema,
          remediation: "Read the run with goppi 0.0.6.",
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  it("rejects removed historical result schemas in LocalRunResultSchema", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-historical-pairing-"))
    const pausedRoot = await mkdtemp(join(tmpdir(), "goppi-historical-pairing-paused-"))
    try {
      const v1Cycle = await historicalCycle(root, 1)
      const v2Cycle = await historicalCycle(root, 2)
      const v3Cycle = await historicalCycle(pausedRoot, 1, true)
      expect(
        (["v1", "v2"] as const).flatMap((reservationVersion) => [
          historicalPair(reservationVersion, v1Cycle, 1),
          historicalPair(reservationVersion, v2Cycle, 2),
          historicalPair(reservationVersion, v3Cycle, 3),
        ]),
      ).toEqual([
        ["goppi.local_run_reservation.v1", "goppi.local_run_result.v1", false],
        ["goppi.local_run_reservation.v1", "goppi.local_run_result.v2", false],
        ["goppi.local_run_reservation.v1", "goppi.local_run_result.v3", false],
        ["goppi.local_run_reservation.v2", "goppi.local_run_result.v1", false],
        ["goppi.local_run_reservation.v2", "goppi.local_run_result.v2", false],
        ["goppi.local_run_reservation.v2", "goppi.local_run_result.v3", false],
      ])
    } finally {
      await Promise.all(
        [root, pausedRoot].map((path) => rm(path, { recursive: true, force: true })),
      )
    }
  })

  it("replays a sealed historical result without live inventory state or filesystem writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-historical-replay-"))
    try {
      const { plan, cycle } = await historicalRun(root, 1)
      const reserved = reservation(cycle.run_id, "historical-replay", plan.content_digest)
      await publishHistoricalLocalRunReservation(root, reserved)
      const stored = await publishHistoricalLocalRunResult(
        root,
        {
          schema: "goppi.local_run_result.v1",
          reservation: reserved,
          cycle,
          profile: "synthetic_conformance",
          observations: [],
        },
        KEY,
      )
      const runRoot = join(root, ".goppi/runs", cycle.run_id.slice(7))
      const runEntries = await readdir(runRoot)
      expect(runEntries).not.toContain("inventory-presence.json")
      expect(runEntries).not.toContain("native-observations")
      expect(runEntries).not.toContain("docker-observations")
      expect(runEntries).not.toContain("transport-waits")
      expect(runEntries).not.toContain("resume-replays")
      const before = await projectFiles(root)

      await expect(loadLocalRunResult(root, reserved.alias, KEY)).resolves.toEqual(stored)
      expect(await projectFiles(root)).toEqual(before)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("new local run reservation/result pairing", () => {
  it("stores v4 with authenticated inventory and replays the sealed result after live inventory loss", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-v4-sealed-replay-"))
    try {
      const { reserved, cycle } = await reservedCurrentRun(root, "v4-sealed", null, true)
      const stored = await storeLocalRunResult(root, v4Payload(reserved, cycle), KEY)
      expect(stored.schema).toBe("goppi.local_run_result.v4")
      const paths = deriveLocalRunInventoryPresencePaths(reserved)
      for (const path of [
        paths.observations,
        paths.transportWaits,
        paths.resumeReplays,
        paths.marker,
      ])
        await rm(join(root, path), { recursive: true, force: true })

      // Without the marker the version is unknown, so the reader reopens the evidence the run left.
      await expect(loadLocalRunResult(root, reserved.alias, KEY)).resolves.toEqual(stored)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(["observations", "transportWaits", "resumeReplays", "marker"] as const)(
    "refuses direct v4 sealing when %s is missing without recreating it",
    async (lost) => {
      const cycleRoot = await mkdtemp(join(tmpdir(), "goppi-v4-cycle-source-"))
      const root = await mkdtemp(join(tmpdir(), "goppi-v4-missing-inventory-"))
      try {
        const cycle = await historicalCycle(cycleRoot, 1, true)
        const reserved = presenceReservation(cycle.run_id, `missing-${lost}`, "prohibited")
        if (reserved.schema !== "goppi.local_run_reservation.v3") throw new Error("expected v3")
        await reserveLocalRun(root, reserved, KEY, null)
        const paths = deriveLocalRunInventoryPresencePaths(reserved)
        await rm(join(root, paths[lost]), { recursive: true, force: true })

        await expect(storeLocalRunResult(root, v4Payload(reserved, cycle), KEY)).rejects.toThrow(
          "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
        )
        await expect(
          readFile(join(root, ".goppi/runs", cycle.run_id.slice(7), "local-result.json")),
        ).rejects.toMatchObject({ code: "ENOENT" })
      } finally {
        await Promise.all(
          [cycleRoot, root].map((path) => rm(path, { recursive: true, force: true })),
        )
      }
    },
  )

  it.each(["malformed_marker", "nonprivate_inventory", "symlinked_inventory"] as const)(
    "refuses direct v4 sealing with %s",
    async (fault) => {
      const cycleRoot = await mkdtemp(join(tmpdir(), "goppi-v4-cycle-source-"))
      const root = await mkdtemp(join(tmpdir(), "goppi-v4-invalid-presence-"))
      try {
        const cycle = await historicalCycle(cycleRoot, 1, true)
        const reserved = presenceReservation(cycle.run_id, `invalid-${fault}`, "prohibited")
        if (reserved.schema !== "goppi.local_run_reservation.v3") throw new Error("expected v3")
        await reserveLocalRun(root, reserved, KEY, null)
        const paths = deriveLocalRunInventoryPresencePaths(reserved)
        if (fault === "malformed_marker")
          await writeFile(join(root, paths.marker), "{}\n", { mode: 0o600 })
        else if (fault === "nonprivate_inventory")
          await chmod(join(root, paths.observations), 0o755)
        else {
          await rm(join(root, paths.observations), { recursive: true })
          await symlink(cycleRoot, join(root, paths.observations))
        }

        await expect(storeLocalRunResult(root, v4Payload(reserved, cycle), KEY)).rejects.toThrow(
          "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
        )
        await expect(
          readFile(join(root, ".goppi/runs", cycle.run_id.slice(7), "local-result.json")),
        ).rejects.toMatchObject({ code: "ENOENT" })
      } finally {
        await Promise.all(
          [cycleRoot, root].map((path) => rm(path, { recursive: true, force: true })),
        )
      }
    },
  )

  it("does not recreate a run root lost after v4 sealing preflight", async () => {
    const cycleRoot = await mkdtemp(join(tmpdir(), "goppi-v4-cycle-source-"))
    const root = await mkdtemp(join(tmpdir(), "goppi-v4-parent-loss-"))
    try {
      const cycle = await historicalCycle(cycleRoot, 1, true)
      const reserved = presenceReservation(cycle.run_id, "parent-lost-before-seal", "prohibited")
      if (reserved.schema !== "goppi.local_run_reservation.v3") throw new Error("expected v3")
      await reserveLocalRun(root, reserved, KEY, null)
      const runRoot = join(root, ".goppi/runs", cycle.run_id.slice(7))
      const original = immutableArtifacts.writeImmutableProjectJson
      const write = vi.spyOn(immutableArtifacts, "writeImmutableProjectJson")
      write.mockImplementation(async (...args) => {
        if (typeof args[1] === "string" && args[1].endsWith("/local-result.json"))
          await rm(runRoot, { recursive: true })
        return original(...args)
      })

      await expect(storeLocalRunResult(root, v4Payload(reserved, cycle), KEY)).rejects.toThrow(
        "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
      )
      await expect(readdir(runRoot)).rejects.toMatchObject({ code: "ENOENT" })
      write.mockRestore()
    } finally {
      vi.restoreAllMocks()
      await Promise.all([cycleRoot, root].map((path) => rm(path, { recursive: true, force: true })))
    }
  })

  it("accepts only reservation v3 with result v4 across the generation boundary", async () => {
    const roots = await Promise.all([
      mkdtemp(join(tmpdir(), "goppi-v4-pair-v1-")),
      mkdtemp(join(tmpdir(), "goppi-v4-pair-v2-")),
    ])
    try {
      const v1Cycle = await historicalCycle(roots[0], 1, true)
      const v2Cycle = await historicalCycle(roots[1], 2)
      const v3ForV1 = presenceReservation(v1Cycle.run_id, "new-v1-cycle", "prohibited")
      const v3ForV2 = presenceReservation(v2Cycle.run_id, "new-v2-cycle", "prohibited")
      const historicalV1 = reservation(v1Cycle.run_id, "historical-for-v4")
      const historicalV2 = admittedReservation("historical-v2-for-v4", v1Cycle.run_id)

      expect([
        parsesResult(v3ForV1, v1Cycle, "goppi.local_run_result.v1"),
        parsesResult(v3ForV2, v2Cycle, "goppi.local_run_result.v2"),
        parsesResult(v3ForV1, v1Cycle, "goppi.local_run_result.v3", {
          holdout_exposure: { status: "not_reached" },
        }),
        parsesResult(historicalV1, v1Cycle, "goppi.local_run_result.v4"),
        parsesResult(historicalV2, v1Cycle, "goppi.local_run_result.v4", { backend: "native" }),
        parsesResult(v3ForV1, v1Cycle, "goppi.local_run_result.v4"),
      ]).toEqual([false, false, false, false, false, true])
    } finally {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    }
  })

  it("requires an explicit matching Docker backend and the exact holdout contract", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-v4-docker-contract-"))
    const completedRoot = await mkdtemp(join(tmpdir(), "goppi-v4-docker-completed-"))
    try {
      const cycle = await historicalCycle(root, 1, true)
      const completedCycle = await historicalCycle(completedRoot, 1)
      const prohibited = presenceReservation(cycle.run_id, "docker-prohibited", "prohibited")
      const completedProhibited = presenceReservation(
        completedCycle.run_id,
        "docker-completed-prohibited",
        "prohibited",
      )
      const required = presenceReservation(cycle.run_id, "docker-required", "required")
      const holdout = { holdout_exposure: { status: "not_reached" as const } }

      expect([
        parsesResult(prohibited, cycle, "goppi.local_run_result.v4"),
        parsesResult(prohibited, cycle, "goppi.local_run_result.v4", { omitBackend: true }),
        parsesResult(prohibited, cycle, "goppi.local_run_result.v4", { backend: "native" }),
        parsesResult(required, cycle, "goppi.local_run_result.v4"),
        parsesResult(required, cycle, "goppi.local_run_result.v4", holdout),
        parsesResult(prohibited, cycle, "goppi.local_run_result.v4", holdout),
        parsesResult(completedProhibited, completedCycle, "goppi.local_run_result.v4"),
      ]).toEqual([true, false, false, false, true, false, true])
    } finally {
      await Promise.all(
        [root, completedRoot].map((path) => rm(path, { recursive: true, force: true })),
      )
    }
  })

  it("refuses direct v3 reservation and v4 result persistence before marker initialization", async () => {
    const reservationRoot = await mkdtemp(join(tmpdir(), "goppi-v3-direct-reservation-"))
    const resultRoot = await mkdtemp(join(tmpdir(), "goppi-v4-direct-result-"))
    try {
      const reservationCycle = await historicalCycle(reservationRoot, 1, true)
      const refusedReservation = presenceReservation(
        reservationCycle.run_id,
        "direct-v3-refused",
        "prohibited",
      )
      await expect(
        reserveLocalRun(
          reservationRoot,
          refusedReservation,
          undefined as unknown as Uint8Array,
          null,
        ),
      ).rejects.toThrow("LOCAL_RUN_INVENTORY_PRESENCE_INVALID")
      await expect(
        readFile(join(reservationRoot, ".goppi/runs/by-alias", `${refusedReservation.alias}.json`)),
      ).rejects.toMatchObject({ code: "ENOENT" })

      const resultCycle = await historicalCycle(resultRoot, 1, true)
      const reserved = presenceReservation(resultCycle.run_id, "direct-v4-refused", "prohibited")
      await publishReservationFixture(resultRoot, reserved)
      await expect(
        storeLocalRunResult(resultRoot, v4Payload(reserved, resultCycle), KEY),
      ).rejects.toThrow("LOCAL_RUN_INVENTORY_PRESENCE_INVALID")
      await expect(
        readFile(join(resultRoot, ".goppi/runs", resultCycle.run_id.slice(7), "local-result.json")),
      ).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await Promise.all(
        [reservationRoot, resultRoot].map((root) => rm(root, { recursive: true, force: true })),
      )
    }
  })

  it("pins the v4 HMAC domain and reads sealed results without live inventory", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-v4-load-golden-"))
    try {
      const { plan, cycle } = await historicalRun(root, 1)
      const reserved = presenceReservation(
        cycle.run_id,
        "v4-load-golden",
        "prohibited",
        "docker",
        plan.content_digest,
      )
      const payload = v4Payload(reserved, cycle)
      const authenticationTag = calculateLocalRunResultAuthenticationTag(payload, KEY)
      expect(authenticationTag).toBe(
        `sha256:${createHmac("sha256", KEY)
          .update("goppi:local-run-result:v4\0")
          .update(canonicalJson(payload))
          .digest("hex")}`,
      )
      const result = { ...payload, authentication_tag: authenticationTag }
      await publishReservationFixture(root, reserved)
      await writeImmutableProjectJson(
        root,
        `.goppi/runs/${cycle.run_id.slice(7)}/local-result.json`,
        result,
      )
      const before = await projectFiles(root)

      await expect(loadLocalRunResult(root, reserved.alias, KEY)).resolves.toEqual(result)
      expect(await projectFiles(root)).toEqual(before)
      const runEntries = await readdir(join(root, ".goppi/runs", cycle.run_id.slice(7)))
      expect(runEntries).toEqual(["artifacts", "local-result.json", "stages"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("attempt accounting contract compatibility", () => {
  it("preserves accepted accounting values and strict optional cache semantics", () => {
    expect(ObservedUsageSchema.parse(OBSERVED_USAGE)).toEqual(OBSERVED_USAGE)
    expect(UnknownAttemptCostSchema.parse(UNKNOWN_ATTEMPT_COST)).toEqual(UNKNOWN_ATTEMPT_COST)
    expect(ProviderOutageSchema.parse(PROVIDER_OUTAGE)).toEqual(PROVIDER_OUTAGE)
    expect(
      ObservedUsageSchema.safeParse({ ...OBSERVED_USAGE, cache_tokens: undefined }).success,
    ).toBe(false)
    expect(
      UnknownAttemptCostSchema.safeParse({ ...UNKNOWN_ATTEMPT_COST, inferred_cost_usd: 0 }).success,
    ).toBe(false)
    expect(
      ProviderOutageSchema.safeParse({ ...PROVIDER_OUTAGE, completed_assistant_messages: 0 })
        .success,
    ).toBe(false)
  })

  it.each([
    ["v1", LocalReceiptObservationV1Schema, {}],
    [
      "v2",
      LocalReceiptObservationV2Schema,
      {
        schema: "goppi.local_process_observation.v2",
        repeat_index: 0,
        repeat_run_id: DIGEST,
      },
    ],
  ])("keeps %s accounting exclusivity errors and paths stable", (_label, schema, version) => {
    const observation = { ...accountingObservation(), ...version }
    const bothCosts = schema.safeParse({
      ...observation,
      usage: OBSERVED_USAGE,
      unknown_cost: UNKNOWN_ATTEMPT_COST,
    })
    expect(bothCosts.success).toBe(false)
    if (bothCosts.success) throw new Error("expected conflicting costs to be rejected")
    expect(bothCosts.error.issues).toContainEqual({
      code: "custom",
      message: "an attempt cannot report both observed usage and an unknown cost",
      path: ["unknown_cost"],
    })

    const outageWithoutUsage = schema.safeParse({
      ...observation,
      provider_outage: PROVIDER_OUTAGE,
    })
    expect(outageWithoutUsage.success).toBe(false)
    if (outageWithoutUsage.success) throw new Error("expected unmeasured outage to be rejected")
    expect(outageWithoutUsage.error.issues).toContainEqual({
      code: "custom",
      message: "a provider outage must accompany the billed attempt it interrupted",
      path: ["provider_outage"],
    })

    expect(
      schema.parse({ ...observation, usage: OBSERVED_USAGE, provider_outage: PROVIDER_OUTAGE }),
    ).toEqual({ ...observation, usage: OBSERVED_USAGE, provider_outage: PROVIDER_OUTAGE })

    // Only a runner has a model answer. A record without the field stays without it: not checked.
    const answer_stop = { final: "output_limit", other_cut_responses: 0 }
    expect(schema.parse({ ...observation, answer_stop })).toEqual({ ...observation, answer_stop })
    expect(schema.parse(observation)).toEqual(observation)
    const verifier = schema.safeParse({ ...observation, operation: "verifier", answer_stop })
    expect(verifier.error?.issues).toContainEqual({
      code: "custom",
      message: "only a runner attempt has a model answer",
      path: ["answer_stop"],
    })

    // An attempt that got an answer without usage was billed too. A transport failure was not.
    const unreported = {
      ...observation,
      unknown_cost: {
        kind: "usage_not_reported",
        completed_assistant_messages: 1,
        lower_bound: {
          input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          pi_reported_cost_usd: 0,
        },
      },
      provider_outage: PROVIDER_OUTAGE,
    }
    expect(schema.parse(unreported)).toEqual(unreported)
    expect(schema.safeParse({ ...unreported, unknown_cost: UNKNOWN_ATTEMPT_COST }).success).toBe(
      false,
    )

    // Model names come from completed messages, so they need the same fact.
    const named = {
      ...observation,
      response_model: {
        completed_messages: 1,
        other_name_messages: 1,
        other_name_count: 1,
        other_names: ["served-model-a"],
      },
    }
    const accepted = { ...named, usage: OBSERVED_USAGE }
    expect(schema.parse(accepted)).toEqual(accepted)
    for (const wrong of [
      named,
      { ...named, unknown_cost: UNKNOWN_ATTEMPT_COST },
      { ...accepted, operation: "verifier" },
    ])
      expect(schema.safeParse(wrong).success).toBe(false)

    // Selected models can be stored on any Pi runner attempt, even when usage is absent (e.g. error or stop).
    const selected_model = {
      messages: 1,
      model_count: 1,
      models: [{ provider: "openai_compatible", model: "bigger-model", messages: 1 }],
      other_than_plan: true as const,
    }
    const withSelected = { ...observation, selected_model }
    expect(schema.parse(withSelected)).toEqual(withSelected)
    expect(schema.parse({ ...withSelected, usage: OBSERVED_USAGE })).toEqual({
      ...withSelected,
      usage: OBSERVED_USAGE,
    })
    for (const wrong of [
      { ...withSelected, operation: "verifier" },
      { ...observation, selected_model: { messages: 0, model_count: 0, models: [] } },
      {
        ...observation,
        selected_model: { ...selected_model, models: [] },
      },
    ])
      expect(schema.safeParse(wrong).success).toBe(false)

    // Images are counted in the messages of an attempt that completed at least one response.
    const image_delivery = { images: 2, not_sent: 2, resized: 1 }
    const withImages = { ...observation, usage: OBSERVED_USAGE, image_delivery }
    expect(schema.parse(withImages)).toEqual(withImages)
    for (const wrong of [
      { ...observation, image_delivery },
      { ...withImages, operation: "verifier" },
      { ...withImages, image_delivery: { images: 0, not_sent: 0, resized: 0 } },
      { ...withImages, image_delivery: { ...image_delivery, not_sent: 3 } },
      { ...withImages, image_delivery: { ...image_delivery, name: "chart.png" } },
    ])
      expect(schema.safeParse(wrong).success).toBe(false)
  })
})

describe("transport wait contract compatibility", () => {
  const EligibleWaitsSchema = z
    .array(LocalTransportWaitSchema)
    .readonly()
    .superRefine((waits, context) =>
      validateTransportWaitBindings(waits, new Set(["eligible-attempt"]), context),
    )

  it("preserves the strict V1 record and accepts an eligible subset", () => {
    const wait = transportWait("eligible-attempt")
    expect(LocalTransportWaitSchema.parse(wait)).toEqual(wait)
    expect(EligibleWaitsSchema.parse([wait])).toEqual([wait])
    expect(EligibleWaitsSchema.parse([])).toEqual([])
    expect(LocalTransportWaitSchema.safeParse({ ...wait, inferred: true }).success).toBe(false)
  })

  it.each([
    ["a foreign attempt", [transportWait("foreign-attempt")]],
    ["a duplicate attempt", [transportWait("eligible-attempt"), transportWait("eligible-attempt")]],
  ])("keeps the exact binding diagnostic for %s", (_label, waits) => {
    const parsed = EligibleWaitsSchema.safeParse(waits)
    expect(parsed.success).toBe(false)
    if (parsed.success) throw new Error("expected wait binding rejection")
    expect(parsed.error.issues).toContainEqual({
      code: "custom",
      message:
        "a transport wait must follow a recorded transport failure or provider outage, at most once",
      path: ["transport_waits"],
    })
  })
})

function admittedReservation(alias: string, runId = DIGEST) {
  const core = {
    backend: "native" as const,
    alias,
    plan_digest: DIGEST,
    execution_identity_digest: DIGEST,
    run_id: runId,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
  }
  const policy = createPairedTrajectoryRetentionPolicy(6)
  return createHistoricalLocalRunReservation({
    schema: "goppi.local_run_reservation.v2",
    ...core,
    trajectory_admission: createPairedTrajectoryAdmission(
      {
        cycle_run_id: runId,
        plan_digest: DIGEST,
        execution_identity_digest: DIGEST,
        core_reservation_digest: calculateLocalRunReservationCoreDigest(core),
        capture_profile: "native_pi_1_3_lifecycle.v1",
        planned_repeat_count: 1,
        planned_unit_count: 6,
        retention_policy: policy,
        policy_digest: calculatePairedTrajectoryPolicyDigest(policy),
      },
      KEY,
    ),
  })
}

async function historicalCycle(root: string, repeats: 1 | 2, pauseBeforeHoldout = false) {
  return (await historicalRun(root, repeats, pauseBeforeHoldout)).cycle
}

/** A fixture cycle and the plan it ran under, stored in `root` with the evidence it left. */
function historicalRun(root: string, repeats: 1 | 2, pauseBeforeHoldout = false) {
  return runFixtureCycle(
    root,
    fixtureAuthoring("v5", repeats),
    pauseBeforeHoldout ? { pauseAfterStage: "same_batch" } : {},
  )
}

/**
 * A current run in one project: the plan is stored, the run reserved as a current goppi reserves
 * it (before its cycle, with a marker recording `fixedProgramVersion`), then the cycle runs and
 * leaves its evidence there.
 */
async function reservedCurrentRun(
  root: string,
  alias: string,
  fixedProgramVersion: number | null,
  pauseBeforeHoldout = false,
) {
  const authoring = fixtureAuthoring("v5", 1)
  const pause = pauseBeforeHoldout ? { pauseAfterStage: "same_batch" as const } : {}
  const plan = await storeFixturePlan(root, authoring)
  const reserved = presenceReservation(
    await fixtureRunId(root, plan, pause),
    alias,
    "prohibited",
    "docker",
    plan.content_digest,
  )
  if (reserved.schema !== "goppi.local_run_reservation.v3") throw new Error("expected v3")
  await reserveLocalRun(root, reserved, KEY, fixedProgramVersion)
  const { cycle } = await runFixtureCycle(root, authoring, pause)
  if (cycle.run_id !== reserved.run_id) throw new Error("the cycle ran under another run id")
  return { reserved, cycle }
}

function historicalPair(
  reservationVersion: "v1" | "v2",
  cycle: Awaited<ReturnType<typeof historicalCycle>>,
  resultVersion: 1 | 2 | 3,
) {
  const reserved =
    reservationVersion === "v1"
      ? reservation(cycle.run_id, `pair-v1-result-${resultVersion}`)
      : admittedReservation(`pair-v2-result-${resultVersion}`, cycle.run_id)
  return [
    reserved.schema,
    `goppi.local_run_result.v${resultVersion}`,
    parsesHistoricalPair(reserved, cycle, resultVersion),
  ]
}

function parsesHistoricalPair(
  reserved: LocalRunReservation,
  cycle: Awaited<ReturnType<typeof historicalCycle>>,
  resultVersion: 1 | 2 | 3,
): boolean {
  const common = {
    ...(reserved.backend === undefined ? {} : { backend: reserved.backend }),
    reservation: reserved,
    cycle,
    profile: "synthetic_conformance" as const,
    observations: [],
    authentication_tag: DIGEST,
  }
  return LocalRunResultSchema.safeParse(
    resultVersion === 3
      ? {
          ...common,
          schema: "goppi.local_run_result.v3",
          holdout_exposure: { status: "not_reached" },
        }
      : { ...common, schema: `goppi.local_run_result.v${resultVersion}` },
  ).success
}

function presenceReservation(
  runId: string,
  alias: string,
  holdoutExposure: "required" | "prohibited",
  backend: "native" | "docker" = "docker",
  planDigest = DIGEST,
) {
  return createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    backend,
    alias,
    plan_digest: planDigest,
    execution_identity_digest: DIGEST,
    run_id: runId,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
    result_contract: {
      schema: "goppi.local_run_result.v4",
      holdout_exposure: holdoutExposure,
    },
  })
}

function parsesResult(
  reserved: LocalRunReservation,
  cycle: Awaited<ReturnType<typeof historicalCycle>>,
  schema: `goppi.local_run_result.v${1 | 2 | 3 | 4}`,
  options: Readonly<{
    backend?: "native" | "docker"
    omitBackend?: boolean
    holdout_exposure?: { readonly status: "not_reached" }
  }> = {},
): boolean {
  return LocalRunResultSchema.safeParse({
    schema,
    ...(options.omitBackend ? {} : { backend: options.backend ?? reserved.backend }),
    reservation: reserved,
    cycle,
    profile: "synthetic_conformance",
    observations: [],
    ...(options.holdout_exposure === undefined
      ? {}
      : { holdout_exposure: options.holdout_exposure }),
    authentication_tag: DIGEST,
  }).success
}

function v4Payload(
  reserved: LocalRunReservation,
  cycle: Awaited<ReturnType<typeof historicalCycle>>,
) {
  return {
    schema: "goppi.local_run_result.v4" as const,
    backend: "docker" as const,
    reservation: reserved,
    cycle,
    profile: "synthetic_conformance" as const,
    observations: [],
  }
}

function publishReservationFixture(root: string, reserved: LocalRunReservation) {
  return writeImmutableProjectJson(root, `.goppi/runs/by-alias/${reserved.alias}.json`, reserved)
}

function canonicalBytes(value: unknown) {
  const bytes = `${canonicalJson(value)}\n`
  return {
    byteLength: Buffer.byteLength(bytes),
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  }
}

async function projectFiles(root: string): Promise<readonly string[]> {
  return (await readdir(root, { recursive: true })).sort()
}

function accountingObservation() {
  return {
    stage: "held_in" as const,
    variant: "candidate" as const,
    case_id: "accounting-case",
    operation: "runner" as const,
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: "accounting-attempt",
      request_digest: DIGEST,
      image_repo_digest: `node@${DIGEST}`,
      image_id: DIGEST,
      platform: "linux",
      architecture: "amd64",
      container_id: null,
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: DIGEST,
      stderr_digest: DIGEST,
      observed_started_at: "2026-10-26T00:00:00.000Z",
      observed_finished_at: "2026-10-26T00:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
}

function transportWait(attemptId: string) {
  return {
    schema: "goppi.transport_wait.v1" as const,
    attempt_id: attemptId,
    started_at: "2026-10-26T00:00:00.000Z",
    ended_at: "2026-10-26T00:00:15.000Z",
    outcome: "connected" as const,
    budget_seconds: 1_800,
    waited_seconds: 15,
    probes: [
      {
        delay_seconds: 0,
        connected: true,
        observed_at: "2026-10-26T00:00:15.000Z",
      },
    ],
  }
}
