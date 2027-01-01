import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { loadLocalObservations } from "../../../src/application/live-execution/observation-store.js"
import { loadAuthenticatedNativePairedRun } from "../../../src/application/live-execution/paired-run-projection.js"
import { loadPairedTrajectoryForRun } from "../../../src/application/live-execution/paired-trajectory-source.js"
import type { LocalReceiptObservation } from "../../../src/application/live-execution/run-store.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../../src/application/paired-run-handoff.js"
import type { LocalNativeExecutor } from "../../../src/runtime/native-contracts.js"
import { sealNativeProcessReceipt } from "../../../src/runtime/native-contracts.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

const roots = new Set<string>()
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("paired trajectory occupied-slot recovery", () => {
  it("preserves crash-time bytes for mixed timeout/lost-answer recovery without rerunning", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-recovery-"))
    roots.add(root)
    const fixture = await preparePairedTrajectoryCycleFixture(root)
    const timeout = timeoutFirstRunner(fixture.executor)
    let crashed = false
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan: fixture.plan,
        runAlias: "trajectory-recovery",
        resolveCredential: fixture.resolveCredential,
        nativeExecutor: timeout.executor,
        beforeStagePublication: () => {
          if (!crashed) {
            crashed = true
            throw new Error("SIMULATED_AFTER_CAPTURE_BEFORE_STAGE_PUBLICATION")
          }
        },
      }),
    ).rejects.toThrow("SIMULATED_AFTER_CAPTURE_BEFORE_STAGE_PUBLICATION")

    const reservation = JSON.parse(
      await readFile(join(root, ".goppi/runs/by-alias/trajectory-recovery.json"), "utf8"),
    )
    const captureDirectory = join(
      root,
      ".goppi/runs",
      reservation.run_id.slice("sha256:".length),
      "trajectory-v1",
    )
    const before = await captureBytes(captureDirectory)
    expect(before.size).toBe(4)
    const callsBeforeResume = timeout.calls()
    const credentialCallsBeforeResume = fixture.credentialCalls()
    const key = await loadLocalIntegrityKey(root, { create: false })
    const observationsBeforeResume = await loadLocalObservations(
      root,
      reservation.run_id,
      key,
      "native",
    )
    const runnerBillingBeforeResume = billingVector(observationsBeforeResume)
    const recovered = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan: fixture.plan,
      runAlias: "trajectory-recovery",
      resolveCredential: fixture.resolveCredential,
      nativeExecutor: timeout.executor,
    })
    expect(timeout.calls()).toBe(callsBeforeResume)
    expect(fixture.credentialCalls()).toBe(credentialCallsBeforeResume)
    expect(recovered.cycle.status).toBe("stopped")
    expect(recovered.resume_replays?.length).toBeGreaterThan(0)
    expect(await captureBytes(captureDirectory)).toEqual(before)

    const source = await loadAuthenticatedNativePairedRun({
      projectRoot: root,
      alias: "trajectory-recovery",
    })
    const runnerBilling = billingVector(source.result.observations)
    expect(runnerBilling).toEqual(runnerBillingBeforeResume)
    expect(
      runnerBilling.reduce(
        (sum, observation) => sum + (observation.usage?.pi_reported_cost_usd ?? 0),
        0,
      ),
    ).toBeGreaterThan(0)
    const recoveredOutcomes = source.stages.flatMap((stage) =>
      stage.executionStatus === "evaluated"
        ? stage.facts.repeats.flatMap((repeat) =>
            [repeat.baseline, repeat.candidate].flatMap((bundle) =>
              bundle.outcomes.map(({ outcome }) => outcome),
            ),
          )
        : [],
    )
    expect(recoveredOutcomes).toContainEqual({ kind: "unknown", reason: "agent_timeout" })
    expect(recoveredOutcomes).toContainEqual({ kind: "unknown", reason: "infra" })
    expect(recoveredOutcomes.some((outcome) => outcome.kind === "binary")).toBe(false)
    const units = await loadPairedTrajectoryForRun({
      projectRoot: root,
      source,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      deadline: performance.now() + 30_000,
    })
    expect(timeout.calls()).toBe(callsBeforeResume)
    expect(units).toHaveLength(4)
    expect(
      units.every(
        (unit) =>
          unit.source_availability === "not_retained" &&
          unit.unavailable_reason === "recovered_bundle_not_retained" &&
          unit.cases.every(({ spans }) => spans.length === 0),
      ),
    ).toBe(true)
    const exportRoot = await mkdtemp(join(tmpdir(), "goppi-recovered-handoff-"))
    roots.add(exportRoot)
    const firstExport = await exportPairedRun({
      projectRoot: root,
      alias: "trajectory-recovery",
      outputRoot: join(exportRoot, "recovered-handoff-a"),
    })
    expect(await verifyPairedRunExchange({ inputRoot: firstExport.output })).toMatchObject({
      status: "valid",
      layout: "paired_trajectory_handoff",
      trajectory: { status: "valid" },
    })
    const secondExport = await exportPairedRun({
      projectRoot: root,
      alias: "trajectory-recovery",
      outputRoot: join(exportRoot, "recovered-handoff-b"),
    })
    expect(await handoffBytes(secondExport.output)).toEqual(await handoffBytes(firstExport.output))
    expect(timeout.calls()).toBe(callsBeforeResume)

    const { resume_replays: _resumeReplays, ...withoutResumeProof } = source.result
    await expect(
      loadPairedTrajectoryForRun({
        projectRoot: root,
        source: { ...source, result: withoutResumeProof } as typeof source,
        budget: { remainingBytes: 64 * 1024 * 1024 },
        deadline: performance.now() + 30_000,
      }),
    ).rejects.toMatchObject({ code: "PAIRED_TRAJECTORY_CAPTURE_CONFLICT" })
    expect(await captureBytes(captureDirectory)).toEqual(before)
  }, 120_000)

  it("classifies malformed stored capture bytes as storage failure before replay execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-malformed-recovery-"))
    roots.add(root)
    const fixture = await preparePairedTrajectoryCycleFixture(root)
    let crashed = false
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan: fixture.plan,
        runAlias: "trajectory-malformed",
        resolveCredential: fixture.resolveCredential,
        nativeExecutor: fixture.executor,
        beforeStagePublication: () => {
          if (!crashed) {
            crashed = true
            throw new Error("SIMULATED_MALFORMED_CAPTURE_CRASH")
          }
        },
      }),
    ).rejects.toThrow("SIMULATED_MALFORMED_CAPTURE_CRASH")
    const reservation = JSON.parse(
      await readFile(join(root, ".goppi/runs/by-alias/trajectory-malformed.json"), "utf8"),
    )
    const directory = join(
      root,
      ".goppi/runs",
      reservation.run_id.slice("sha256:".length),
      "trajectory-v1",
    )
    const first = (await readdir(directory)).sort()[0]
    if (first === undefined) throw new Error("missing capture fixture")
    await writeFile(join(directory, first), "{malformed\n")
    const callsBeforeReplay = fixture.calls()
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan: fixture.plan,
        runAlias: "trajectory-malformed",
        resolveCredential: fixture.resolveCredential,
        nativeExecutor: fixture.executor,
      }),
    ).rejects.toMatchObject({ code: "PAIRED_TRAJECTORY_STORAGE_FAILED" })
    expect(fixture.calls()).toBe(callsBeforeReplay)
  }, 120_000)
})

function timeoutFirstRunner(base: LocalNativeExecutor): {
  executor: LocalNativeExecutor
  calls: () => number
} {
  let calls = 0
  let timedOut = false
  return {
    calls: () => calls,
    executor: {
      execute: async (request, options) => {
        calls += 1
        const observed = await base.execute(request, options)
        if (timedOut || request.operation !== "runner" || observed.kind !== "observed")
          return observed
        timedOut = true
        const { content_digest: _contentDigest, ...receipt } = observed.receipt
        return {
          ...observed,
          process: { kind: "timeout" as const, stdout: observed.process.stdout, stderr: "" },
          receipt: sealNativeProcessReceipt({
            ...receipt,
            termination_reason: "timeout",
            exit_code: null,
            exit_signal: null,
          }),
        }
      },
      recover: (attemptId) => base.recover(attemptId),
    },
  }
}

async function captureBytes(directory: string): Promise<ReadonlyMap<string, string>> {
  const entries = (await readdir(directory)).sort()
  return new Map(
    await Promise.all(
      entries.map(async (name) => [name, await readFile(join(directory, name), "utf8")] as const),
    ),
  )
}

async function handoffBytes(root: string): Promise<ReadonlyMap<string, string>> {
  const names = [
    "paired/execution.json",
    "paired/manifest.json",
    "paired/rows.jsonl",
    "paired/schema.json",
    "trajectory/manifest.json",
    "trajectory/schema.json",
    "trajectory/trajectory.json",
  ]
  return new Map(
    await Promise.all(
      names.map(async (name) => [name, await readFile(join(root, name), "utf8")] as const),
    ),
  )
}

function billingVector(observations: readonly LocalReceiptObservation[]) {
  return observations
    .filter((observation) => observation.operation === "runner")
    .map((observation) => ({
      attemptId: observation.receipt.attempt_id,
      usage: observation.usage,
      unknownCost: observation.unknown_cost,
    }))
    .sort((left, right) => left.attemptId.localeCompare(right.attemptId))
}
