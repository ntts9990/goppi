import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it } from "vitest"

import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { loadLocalRunResult } from "../../src/application/live-execution/run-store.js"
import { executeReadQuery } from "../../src/application/run-query.js"
import { RunListResultDataSchema } from "../../src/application/usability-contracts.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./live-execution/historical-run-artifacts.js"
import { storageInventory } from "./live-execution/holdout-exposure-fixtures.js"
import { createPairedTrajectoryFixture } from "./live-execution/paired-trajectory-fixture.js"
import {
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./live-execution/stored-run-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

it("does not diagnose a repeated run as complete after referenced verifier evidence disappears or changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-diagnostic-repeat-"))
  roots.add(root)
  const { alias } = await createPairedTrajectoryFixture({ projectRoot: root })
  const key = await loadLocalIntegrityKey(root, { create: false })
  const stored = await loadLocalRunResult(root, alias, key)
  const stage = stored.cycle.stage_artifacts.find(
    (artifact) =>
      artifact.schema === "goppi.cycle_stage_artifact.v2" && artifact.status === "evaluated",
  )
  if (stage?.schema !== "goppi.cycle_stage_artifact.v2" || stage.status !== "evaluated")
    throw new Error("expected stored repeated stage")
  const digest = stage.execution_attestation.repeats[1]?.candidate.evidence_digest
  if (digest === undefined) throw new Error("expected attested repeat evidence")
  const evidencePath = join(root, ".goppi/evidence/verifier", `${digest.slice(7)}.json`)
  const original = await readFile(evidencePath)
  const planPath = join(
    root,
    ".goppi/native-plans",
    `${stored.reservation.plan_digest.slice(7)}.json`,
  )
  const originalPlan = await readFile(planPath)

  await expectAllComplete(root, alias)

  // Loading the result reopens its evidence and plan to check fixed-program evidence, and the
  // read queries report any failure of that check as integrity material that is unavailable.
  await rm(evidencePath)
  await expectAllInvalid(root, alias, "integrity_material_unavailable")

  await writeFile(evidencePath, original, { mode: 0o600 })
  await expectAllComplete(root, alias)

  await writeFile(evidencePath, "{broken\n")
  await expectAllInvalid(root, alias, "integrity_material_unavailable")

  await writeFile(evidencePath, original, { mode: 0o600 })
  for (const damage of ["missing", "corrupt"] as const) {
    await writeFile(planPath, originalPlan, { mode: 0o600 })
    if (damage === "missing") await rm(planPath)
    else await writeFile(planPath, "{broken\n", { mode: 0o600 })
    const inventory = await storageInventory(root)
    await expectAllInvalid(root, alias, "integrity_material_unavailable")
    expect(await storageInventory(root)).toEqual(inventory)
  }
  // At least three times the slowest of six release runs on GitHub's runners: 36 s.
}, 120_000)

it("keeps list, detail, and diagnosis consistent when a completed Docker plan is damaged", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-diagnostic-single-plan-"))
  roots.add(root)
  const key = await loadLocalIntegrityKey(root, { create: true })
  const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v1", 1))
  const alias = "a-complete"
  const reservation = await reserveFixtureRun(root, plan, cycle, alias)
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
  const planDirectory = join(root, ".goppi/docker-plans")
  const planPath = join(planDirectory, `${plan.content_digest.slice(7)}.json`)
  const original = await readFile(planPath)

  for (const damage of ["missing", "corrupt", "digest_mismatch"] as const) {
    await writeFile(planPath, original, { mode: 0o600 })
    if (damage === "missing") await rm(planPath)
    if (damage === "corrupt") await writeFile(planPath, "{broken\n", { mode: 0o600 })
    if (damage === "digest_mismatch")
      await writeFile(
        planPath,
        original.toString("utf8").replace(plan.content_digest, `sha256:${"f".repeat(64)}`),
        { mode: 0o600 },
      )
    const inventory = await storageInventory(root)
    await expectAllInvalid(root, alias, "integrity_material_unavailable")
    expect(await storageInventory(root)).toEqual(inventory)
  }

  await writeFile(planPath, original, { mode: 0o600 })
  const inventory = await storageInventory(root)
  await expectAllComplete(root, alias)
  expect(await storageInventory(root)).toEqual(inventory)

  await publishHistoricalLocalRunReservation(
    root,
    createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      alias: "z-reserved",
      plan_digest: plan.content_digest,
      execution_identity_digest: plan.content_digest,
      run_id: `sha256:${"e".repeat(64)}`,
      workspace_namespace: "a".repeat(64),
      baseline_snapshot_digest: plan.content_digest,
      candidate_snapshot_digest: plan.content_digest,
    }),
  )
  const beforePages = await storageInventory(root)
  const first = RunListResultDataSchema.parse(
    (await executeReadQuery(root, { action: "list_runs", limit: 1 })).data,
  )
  expect(first).toMatchObject({ items: [{ run_alias: alias, storage_state: "complete" }] })
  expect(first.next_cursor).toEqual(expect.any(String))
  const second = await executeReadQuery(root, {
    action: "list_runs",
    limit: 1,
    cursor: first.next_cursor,
  })
  expect(second.data).toMatchObject({
    items: [{ run_alias: "z-reserved", storage_state: "reserved" }],
  })
  expect(await storageInventory(root)).toEqual(beforePages)
})

async function query(
  root: string,
  action: "list_runs" | "get_run" | "diagnose_run",
  alias: string,
) {
  const input = action === "list_runs" ? { action } : { action, run_alias: alias }
  return (await executeReadQuery(root, input)).data
}

async function expectAllComplete(root: string, alias: string) {
  const [list, get, diagnose] = await Promise.all([
    query(root, "list_runs", alias),
    query(root, "get_run", alias),
    query(root, "diagnose_run", alias),
  ])
  expect(list).toMatchObject({ items: [{ storage_state: "complete" }] })
  expect(get).toMatchObject({ storage_state: "complete" })
  expect(diagnose).toMatchObject({
    storage_state: "complete",
    assessment_status: "complete",
    next_actions: [{ action: "review_result", arguments: { run_alias: alias } }],
  })
}

async function expectAllInvalid(root: string, alias: string, reason: string) {
  const [list, get, diagnose] = await Promise.all([
    query(root, "list_runs", alias),
    query(root, "get_run", alias),
    query(root, "diagnose_run", alias),
  ])
  expect(list).toMatchObject({ items: [{ storage_state: "invalid", reason_codes: [reason] }] })
  expect(get).toMatchObject({
    storage_state: "invalid",
    assessment_status: "indeterminate",
    reason_codes: [reason],
  })
  expect(diagnose).toMatchObject({
    storage_state: "invalid",
    assessment_status: "indeterminate",
    reason_codes: [reason],
    next_actions: [],
  })
  expect(diagnose).not.toHaveProperty("outcome")
}
