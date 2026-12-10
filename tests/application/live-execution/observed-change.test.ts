import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { binaryBundle } from "../cycle-verifier-fixtures.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./historical-run-artifacts.js"
import { fixtureAuthoring, runFixtureCycle } from "./stored-run-fixtures.js"

describe("observed change before an interval-bearing stage", () => {
  it.each([
    [true, "unchanged", 0],
    [false, "worse", -1],
  ] as const)(
    "reports completed paired observations when candidate=%s",
    async (candidateValue, observedChange, estimate) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-observed-change-"))
      try {
        const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v1", 1), {
          pauseAfterStage: "same_batch",
          arm: (variant, bundle) =>
            binaryBundle(bundle, variant === "baseline" ? true : candidateValue),
        })
        const key = await loadLocalIntegrityKey(root, { create: true })
        const { reservation } = await publishHistoricalLocalRunReservation(
          root,
          createHistoricalLocalRunReservation({
            schema: "goppi.local_run_reservation.v1",
            alias: "early",
            plan_digest: plan.content_digest,
            execution_identity_digest: plan.content_digest,
            run_id: cycle.run_id,
            workspace_namespace: "a".repeat(64),
            baseline_snapshot_digest: plan.content_digest,
            candidate_snapshot_digest: plan.content_digest,
          }),
        )
        await publishHistoricalLocalRunResult(
          root,
          {
            schema: "goppi.local_run_result.v1",
            reservation,
            cycle,
            profile: "synthetic_conformance",
            observations: [],
          },
          key,
        )
        const resolveCredential = vi.fn(async () => {
          throw new Error("must not resolve model credential")
        })
        const execute = createLocalDockerCommandPort({
          resolveCredential,
          dockerExecutable: "/missing-docker",
        })
        const result = await execute({
          schema: "goppi.command_request.v1",
          command: "report",
          args: ["--run", "early"],
          format: "json",
          host: { kind: "cli", trusted: true, has_ui: false },
          system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
        })
        expect(result).toMatchObject({
          status: "success",
          data: { observed_change: observedChange, accounting: { observed_effect: { estimate } } },
        })
        expect(resolveCredential).not.toHaveBeenCalled()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
