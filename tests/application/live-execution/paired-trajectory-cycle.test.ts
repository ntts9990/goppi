import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { calculateRunId, parseCycleRequest } from "../../../src/application/cycle/boundaries.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { readLocalRunInventoryPresenceMarker } from "../../../src/application/live-execution/inventory-presence.js"
import { prepareLocalNativeCycle } from "../../../src/application/live-execution/native-preparation.js"
import { loadAuthenticatedNativePairedRun } from "../../../src/application/live-execution/paired-run-projection.js"
import { loadPairedTrajectoryForRun } from "../../../src/application/live-execution/paired-trajectory-source.js"
import { executeApplicationCommand } from "../../../src/application/orchestration/command-service.js"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"
import { ProjectConfigSchema } from "../../../src/project/contracts.js"
import { addOrdinaryPrivateFiles } from "../../project/ordinary-private-files.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
} from "./historical-run-artifacts.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

const roots = new Set<string>()
// Removing a project of over 4,096 files can take more than the default 10 s on a busy host.
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
}, 60_000)
describe("paired trajectory native cycle composition", () => {
  it("refuses a resultless v1 reservation without authenticated inventory presence", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-v1-cycle-"))
    roots.add(root)
    const fixture = await preparePairedTrajectoryCycleFixture(root)
    const alias = "trajectory-legacy-v1"
    const prepared = await prepareLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan: fixture.plan,
      runAlias: alias,
    })
    const config = ProjectConfigSchema.parse(
      JSON.parse(await readFile(join(root, ".goppi/config.json"), "utf8")),
    )
    const request = parseCycleRequest({
      schema: "goppi.manual_cycle_request.v2",
      approved_draft_digest: fixture.plan.approved_draft,
      patch: prepared.proposal.manifest,
      execution_identity_digest: prepared.executionIdentityDigest,
    })
    const runId = calculateRunId({
      request,
      approval: prepared.approved.receipt,
      projectConfigDigest: config.content_digest,
      measurementPolicy: MeasurementPolicyV2Schema.parse(fixture.plan.measurement_policy),
      gatePolicy: fixture.plan.gate_policy,
    })
    await loadLocalIntegrityKey(root, { create: true })
    const reservation = createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      backend: "native",
      alias,
      plan_digest: fixture.plan.content_digest,
      execution_identity_digest: prepared.executionIdentityDigest,
      run_id: runId,
      workspace_namespace: prepared.workspaceNamespace,
      baseline_snapshot_digest: prepared.snapshots.baseline.reference.source_digest,
      candidate_snapshot_digest: prepared.snapshots.candidate.reference.source_digest,
    })
    await publishHistoricalLocalRunReservation(root, reservation)
    const reservationPath = join(root, `.goppi/runs/by-alias/${alias}.json`)
    const before = await readFile(reservationPath)
    const calls = fixture.calls()
    const credentialCalls = fixture.credentialCalls()
    await expect(
      runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan: fixture.plan,
        runAlias: alias,
        resolveCredential: fixture.resolveCredential,
        nativeExecutor: fixture.executor,
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_INVENTORY_PRESENCE_INVALID" })
    expect(await readFile(reservationPath)).toEqual(before)
    expect(fixture.calls()).toBe(calls)
    expect(fixture.credentialCalls()).toBe(credentialCalls)
    await expect(
      readdir(join(root, ".goppi/runs", runId.slice("sha256:".length), "trajectory-v1")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  }, 120_000)

  it("runs the real 24-case state machine with two repeats and captures 12 units / 144 rows", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-cycle-"))
    roots.add(root)
    const fixture = await preparePairedTrajectoryCycleFixture(root)
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      runAlias: "trajectory-f2",
      resolveCredential: fixture.resolveCredential,
      nativeExecutor: fixture.executor,
    })
    expect(result.reservation).toMatchObject({
      schema: "goppi.local_run_reservation.v3",
      for_self_improvement_gate: true,
    })
    if (result.reservation.schema !== "goppi.local_run_reservation.v3")
      throw new Error("expected inventory reservation")
    expect(result.reservation.trajectory_admission).toBeDefined()
    // A native Pi run starts no fixed program, so a later version never refuses its resume.
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    expect(
      await readLocalRunInventoryPresenceMarker(fixture.root, result.reservation, key),
    ).toMatchObject({
      schema: "goppi.local_run_inventory_presence.v2",
      fixed_program_version: null,
    })
    expect(
      result.cycle.stage_artifacts.map(({ stage, status }) => ({ stage, status })),
      JSON.stringify(result.cycle),
    ).toEqual([
      { stage: "same_batch", status: "evaluated" },
      { stage: "held_in", status: "evaluated" },
      { stage: "held_out", status: "evaluated" },
    ])
    const source = await loadAuthenticatedNativePairedRun({
      projectRoot: fixture.root,
      alias: "trajectory-f2",
    })
    const beforeRead = fixture.calls()
    const units = await loadPairedTrajectoryForRun({
      projectRoot: fixture.root,
      source,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      deadline: performance.now() + 30_000,
    })
    expect(units).toHaveLength(12)
    expect(units.reduce((sum, unit) => sum + unit.cases.length, 0)).toBe(144)
    expect(units.every(({ source_availability }) => source_availability === "retained")).toBe(true)
    expect(fixture.calls()).toBe(beforeRead)
    const f1 = units
      .filter(({ unit }) => unit.stage === "same_batch")
      .flatMap(({ cases }) => cases.slice(0, 2))
    expect(f1).toHaveLength(8)
    const sameBatch = source.stages.find(
      (stage) => stage.executionStatus === "evaluated" && stage.facts.stage === "same_batch",
    )
    if (sameBatch?.executionStatus !== "evaluated") throw new Error("missing same-batch facts")
    const expectedIds = sameBatch.facts.plannedCaseIds.slice(0, 2)
    expect(fixture.caseIds()).toEqual(expectedIds)
    const f1Outcomes = sameBatch.facts.repeats.flatMap((repeat) =>
      (["baseline", "candidate"] as const).flatMap((arm) =>
        repeat[arm].outcomes
          .filter(({ case_id }) => expectedIds.includes(case_id))
          .map(({ case_id, outcome }) => ({ arm, case_id, outcome })),
      ),
    )
    expect(f1Outcomes).toHaveLength(8)
    expect(
      f1Outcomes.every(({ arm, case_id, outcome }) =>
        outcome.kind !== "binary"
          ? false
          : case_id === expectedIds[0]
            ? outcome.value === (arm === "candidate")
            : outcome.value === true,
      ),
    ).toBe(true)
    const firstStatuses = f1
      .filter(({ row_key }) => row_key.case_id === expectedIds[0])
      .flatMap(({ spans }) => spans.flatMap((span) => (span.kind === "tool" ? [span.status] : [])))
    const unchangedStatuses = f1
      .filter(({ row_key }) => row_key.case_id === expectedIds[1])
      .flatMap(({ spans }) => spans.flatMap((span) => (span.kind === "tool" ? [span.status] : [])))
    expect(firstStatuses).toContain("error")
    expect(firstStatuses).toContain("ok")
    for (const entry of f1.filter((value) => value.row_key.case_id === expectedIds[0])) {
      const toolStatuses = entry.spans.flatMap((span) =>
        span.kind === "tool" ? [span.status] : [],
      )
      expect(toolStatuses).toEqual([entry.row_key.arm === "baseline" ? "error" : "ok"])
    }
    expect(unchangedStatuses.every((status) => status === "ok")).toBe(true)
    expect(fixture.credentialCalls()).toBeGreaterThan(0)
  }, 120_000)

  it("completes, reports and exports a cycle whose verifier directory holds over 4,096 files", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-many-files-"))
    roots.add(root)
    const alias = "trajectory-many-files"
    // The runner stops after same_batch (12 cases, 2 arms, 2 repeats), which keeps the cycle short.
    const fixture = await preparePairedTrajectoryCycleFixture(root, { runnerUnavailableAfter: 48 })
    const verifier = await addOrdinaryPrivateFiles(root, ".goppi/evidence/verifier")
    const before = await readdir(verifier)

    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan: fixture.plan,
      runAlias: alias,
      resolveCredential: fixture.resolveCredential,
      nativeExecutor: fixture.executor,
    })
    expect(result.cycle.stage_artifacts.map(({ stage, status }) => ({ stage, status }))).toEqual([
      { stage: "same_batch", status: "evaluated" },
      { stage: "held_in", status: "closed" },
    ])

    const calls = fixture.calls()
    const local = createLocalDockerCommandPort({
      resolveCredential: async () => {
        throw new Error("a stored run is read without credentials")
      },
    })
    const request = (command: "gate" | "measure" | "report" | "run", args: readonly string[]) =>
      ({
        schema: "goppi.command_request.v1",
        command,
        args,
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: root,
          env: {},
          node_version: process.versions.node,
          platform: process.platform,
        },
      }) as const
    for (const command of ["report", "measure", "gate"] as const)
      expect(await local(request(command, ["--run", alias])), command).toMatchObject({
        status: "success",
      })
    expect(
      await executeApplicationCommand(
        request("run", [
          "export-paired",
          "--run",
          alias,
          "--output",
          join(await exportParent(), "exchange"),
        ]),
      ),
    ).toMatchObject({ status: "success" })
    expect(fixture.calls()).toBe(calls)
    // The other files stay where they were.
    const after = new Set(await readdir(verifier))
    expect(before.filter((name) => !after.has(name))).toEqual([])
  }, 120_000)
})

async function exportParent(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "goppi-trajectory-export-"))
  roots.add(parent)
  return parent
}
