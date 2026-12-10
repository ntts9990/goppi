import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import * as preparation from "../../../src/application/live-execution/preparation.js"
import * as repeatReplay from "../../../src/application/live-execution/repeat-replay.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./historical-run-artifacts.js"
import { fixtureAuthoring, runFixtureCycle } from "./stored-run-fixtures.js"

describe("sealed historical cycle replay", () => {
  it.each([
    ["v1", 1],
    ["v2", 2],
  ] as const)(
    "replays a sealed %s result before preparing an execution",
    async (planVersion, repeats) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-legacy-cycle-replay-"))
      try {
        const key = await loadLocalIntegrityKey(root, { create: true })
        const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring(planVersion, repeats))
        const alias = `legacy-${planVersion}`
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
            schema: repeats === 1 ? "goppi.local_run_result.v1" : "goppi.local_run_result.v2",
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
})
