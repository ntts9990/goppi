import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import * as preparation from "../../../src/application/live-execution/preparation.js"
import * as repeatReplay from "../../../src/application/live-execution/repeat-replay.js"
import { DocumentVersionError } from "../../../src/measurement/document-version.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
  writeRemovedLocalRunResultFixture,
} from "./historical-run-artifacts.js"
import { fixtureAuthoring, runFixtureCycle } from "./stored-run-fixtures.js"

describe("sealed cycle replay", () => {
  it.each([1, 2] as const)(
    "replays a sealed v4 result (%i repeat) before preparing an execution",
    async (repeats) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-sealed-cycle-replay-"))
      try {
        const key = await loadLocalIntegrityKey(root, { create: true })
        const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", repeats))
        const alias = `sealed-r${repeats}`
        const reservation = createHistoricalLocalRunReservation({
          schema: "goppi.local_run_reservation.v1",
          alias,
          plan_digest: plan.content_digest,
          execution_identity_digest: plan.content_digest,
          run_id: cycle.run_id,
          workspace_namespace: "a".repeat(64),
          baseline_snapshot_digest: plan.content_digest,
          candidate_snapshot_digest: plan.content_digest,
        })
        await publishHistoricalLocalRunReservation(root, reservation)
        const stored = await publishHistoricalLocalRunResult(
          root,
          {
            schema: "goppi.local_run_result.v4",
            reservation,
            cycle,
            profile: "synthetic_conformance",
            observations: [],
          },
          key,
        )
        const before = (await readdir(join(root, ".goppi"), { recursive: true })).sort()
        const prepare = vi
          .spyOn(preparation, "prepareLocalDockerCycle")
          .mockRejectedValue(new Error("sealed replay prepared an execution"))
        const verify = vi.spyOn(
          repeatReplay,
          "verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim",
        )

        const replay = runLocalDockerCycle({
          projectRoot: root,
          plan,
          runAlias: alias,
          resolveCredential: async () => {
            throw new Error("sealed replay resolved credentials")
          },
          dockerExecutable: "/missing-docker-on-sealed-replay",
        })
        // The fixture leaves the evidence a real run leaves, which the replay reopens.
        await expect(replay).resolves.toEqual(stored)
        expect(prepare).not.toHaveBeenCalled()
        if (repeats === 1) expect(verify).not.toHaveBeenCalled()
        else expect(verify).toHaveBeenCalledOnce()
        expect((await readdir(join(root, ".goppi"), { recursive: true })).sort()).toEqual(before)
      } finally {
        vi.restoreAllMocks()
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ["goppi.local_run_result.v1", 1],
    ["goppi.local_run_result.v2", 2],
    ["goppi.local_run_result.v3", 1],
  ] as const)(
    "refuses removed %s on replay with VERSION_NOT_READ before preparing an execution",
    async (schema, repeats) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-removed-cycle-replay-"))
      try {
        const key = await loadLocalIntegrityKey(root, { create: true })
        const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", repeats))
        const alias = `removed-${schema.slice(-2)}`
        const reservation = createHistoricalLocalRunReservation({
          schema: "goppi.local_run_reservation.v1",
          alias,
          plan_digest: plan.content_digest,
          execution_identity_digest: plan.content_digest,
          run_id: cycle.run_id,
          workspace_namespace: "a".repeat(64),
          baseline_snapshot_digest: plan.content_digest,
          candidate_snapshot_digest: plan.content_digest,
        })
        await publishHistoricalLocalRunReservation(root, reservation)
        await writeRemovedLocalRunResultFixture(
          root,
          {
            schema,
            reservation,
            cycle,
            profile: "synthetic_conformance",
            observations: [],
            ...(schema === "goppi.local_run_result.v3"
              ? { holdout_exposure: { status: "not_reached" } }
              : {}),
          },
          key,
        )
        const prepare = vi
          .spyOn(preparation, "prepareLocalDockerCycle")
          .mockRejectedValue(new Error("removed replay prepared an execution"))

        await expect(
          runLocalDockerCycle({
            forSelfImprovementGate: true,
            projectRoot: root,
            plan,
            runAlias: alias,
            resolveCredential: async () => {
              throw new Error("removed replay resolved credentials")
            },
            dockerExecutable: "/missing-docker-on-removed-replay",
          }),
        ).rejects.toMatchObject({
          name: DocumentVersionError.name,
          code: "VERSION_NOT_READ",
          version: schema,
          remediation: "Read the run with goppi 0.0.6.",
        })
        expect(prepare).not.toHaveBeenCalled()
      } finally {
        vi.restoreAllMocks()
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
