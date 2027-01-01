import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import {
  admitHoldoutExposure,
  sealHoldoutExposureReceipt,
} from "../../../src/application/live-execution/holdout-exposure.js"
import { HOLDOUT_OVERLAP_ROW_LIMIT } from "../../../src/application/live-execution/holdout-exposure-contracts.js"
import { summarizeHoldoutExposure } from "../../../src/application/live-execution/holdout-exposure-view.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  type LocalRunResult,
  loadLocalRunResult,
} from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import { GetRunResultDataSchema } from "../../../src/application/usability-contracts.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import {
  type ExposureCase,
  exposureCases,
  receiptFile,
  receiptMaterial,
  runDigest,
  storageInventory,
} from "./holdout-exposure-fixtures.js"
import {
  FIXTURE_KEY,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./stored-run-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

const MATERIAL = exposureCases(4, "prior")
// Stored-view commands pass the loaded local integrity key; fixtures keep it in memory.
const VIEW_OPTIONS = { integrityKey: FIXTURE_KEY } as const

describe("held-out exposure view v4", () => {
  it("projects a required v4 result through its authenticated holdout binding", async () => {
    const fixture = await exposureFixture({
      priors: [],
      current: MATERIAL.slice(0, 1),
    })
    const result = {
      ...fixture.result,
      schema: "goppi.local_run_result.v4",
      backend: "docker",
      reservation: {
        ...fixture.result.reservation,
        schema: "goppi.local_run_reservation.v3",
        backend: "docker",
        result_contract: {
          schema: "goppi.local_run_result.v4",
          holdout_exposure: "required",
        },
      },
    } as unknown as LocalRunResult

    const view = await localRunView(fixture.root, result, "gate", VIEW_OPTIONS)

    expect(view).toMatchObject({
      schema: "goppi.local_run_view.v6",
      holdout_exposure: {
        status: "recorded",
        receipt_digest: fixture.receipt.content_digest,
      },
    })
  })

  it("reports exact renamed overlap from captured prior receipts and excludes near matches", async () => {
    const fixture = await exposureFixture({
      priors: [
        { seed: "prior-a", cases: MATERIAL.slice(0, 2) },
        { seed: "prior-b", cases: MATERIAL.slice(0, 1) },
      ],
      current: [
        renamed(MATERIAL[0], "current-1"),
        { ...renamed(MATERIAL[1], "current-2"), instruction: `${MATERIAL[1]?.instruction} ` },
        renamed(MATERIAL[3], "current-3"),
      ],
    })

    const view = await localRunView(fixture.root, fixture.result, "gate", VIEW_OPTIONS)

    expect(view.schema).toBe("goppi.local_run_view.v6")
    expect(view).toMatchObject({
      holdout_exposure: {
        status: "recorded",
        receipt_digest: fixture.receipt.content_digest,
        scan_status: "scan_complete",
        admission_reason_codes: [],
        verification_reason_codes: [],
        case_count: 3,
        captured_reference_count: 2,
        verified_reference_count: 2,
        known_overlap_count: 1,
        distinct_prior_run_count: 2,
        detail_truncated: false,
        overlap: [
          {
            case_id: "current-1",
            case_fingerprint: fixture.receipt.cases[0]?.case_fingerprint,
            prior_run_ids: [runDigest("prior-a"), runDigest("prior-b")].sort(),
          },
        ],
      },
    })
  })

  it("keeps every stored view byte-identical after later receipts are added, without writing", async () => {
    const fixture = await exposureFixture({
      priors: [{ seed: "prior-a", cases: MATERIAL.slice(0, 1) }],
      current: [renamed(MATERIAL[0], "current-1"), renamed(MATERIAL[2], "current-2")],
    })
    const actions = ["cycle", "measure", "gate", "report"] as const
    const before = await Promise.all(
      actions.map(async (action) =>
        canonicalJson(await localRunView(fixture.root, fixture.result, action, VIEW_OPTIONS)),
      ),
    )

    // A later run exposes current-2's material; an earlier view must not change.
    await admit(fixture.root, "later", [renamed(MATERIAL[2], "later-1")])
    const inventory = await storageInventory(fixture.root)
    const reloaded = await loadLocalRunResult(
      fixture.root,
      fixture.result.reservation.alias,
      FIXTURE_KEY,
    )
    const after = await Promise.all(
      actions.map(async (action) =>
        canonicalJson(await localRunView(fixture.root, reloaded, action, VIEW_OPTIONS)),
      ),
    )

    expect(after).toEqual(before)
    expect(await storageInventory(fixture.root)).toEqual(inventory)
  })

  it.each([
    ["deleted", "unavailable_receipt"],
    ["tampered", "invalid_receipt"],
    ["substituted", "invalid_receipt"],
  ] as const)(
    "degrades a %s captured reference while keeping positive overlap from another",
    async (damage, reason) => {
      const fixture = await exposureFixture({
        priors: [
          { seed: "prior-a", cases: MATERIAL.slice(0, 1) },
          { seed: "prior-b", cases: MATERIAL.slice(0, 1) },
        ],
        current: [renamed(MATERIAL[0], "current-1")],
      })
      const damaged = runDigest("prior-a")
      const path = receiptFile(fixture.root, damaged)
      if (damage === "deleted") await rm(path)
      if (damage === "tampered")
        await writeFile(path, (await readFile(path, "utf8")).replace("prior-00000", "prior-99999"))
      if (damage === "substituted") {
        const substitute = sealHoldoutExposureReceipt(
          {
            ...receiptMaterial(identityFor("prior-a"), MATERIAL.slice(1, 2), FIXTURE_KEY),
            history_observation: { status: "scan_complete", reason_codes: [], receipts: [] },
          },
          FIXTURE_KEY,
        )
        await writeFile(path, `${canonicalJson(substitute)}\n`)
      }

      const view = await localRunView(fixture.root, fixture.result, "gate", VIEW_OPTIONS)

      expect(view).toMatchObject({
        holdout_exposure: {
          scan_status: "scan_incomplete",
          admission_reason_codes: [],
          verification_reason_codes: [reason],
          captured_reference_count: 2,
          verified_reference_count: 1,
          known_overlap_count: 1,
          overlap: [{ case_id: "current-1", prior_run_ids: [runDigest("prior-b")] }],
        },
      })
    },
  )

  it("keeps admission-time and verification-time reasons apart", async () => {
    const root = await projectRoot()
    await admit(root, "prior-a", MATERIAL.slice(0, 1))
    await mkdir(join(root, ".goppi/holdout-exposures/not-a-run"), { mode: 0o700 })
    const fixture = await exposureFixture({
      root,
      priors: [],
      current: [renamed(MATERIAL[0], "current-1")],
    })
    await rm(receiptFile(root, runDigest("prior-a")))

    const view = await localRunView(root, fixture.result, "gate", VIEW_OPTIONS)
    const human = renderApplicationCommand(commandResult(view))

    expect(view).toMatchObject({
      holdout_exposure: {
        scan_status: "scan_incomplete",
        admission_reason_codes: ["invalid_entry"],
        verification_reason_codes: ["unavailable_receipt"],
      },
    })
    expect(human).toContain("at admission: invalid_entry; on verification: unavailable_receipt")
  })

  it("never reports absence of overlap across unverified references", async () => {
    const fixture = await exposureFixture({
      priors: [{ seed: "prior-a", cases: MATERIAL.slice(0, 1) }],
      current: [renamed(MATERIAL[0], "current-1")],
    })
    await rm(receiptFile(fixture.root, runDigest("prior-a")))

    const view = await localRunView(fixture.root, fixture.result, "gate", VIEW_OPTIONS)
    const human = renderApplicationCommand(commandResult(view))

    expect(view).toMatchObject({
      holdout_exposure: {
        scan_status: "scan_incomplete",
        verified_reference_count: 0,
        known_overlap_count: 0,
      },
    })
    expect(human).toContain("0 of 1 captured references verified")
    expect(human).toContain("overlap in unverified or unobserved history is unknown")
  })

  it("caps sorted overlap detail at the row limit and reports truncation", async () => {
    const root = await projectRoot()
    const cases = exposureCases(HOLDOUT_OVERLAP_ROW_LIMIT + 1, "wide")
    await admit(root, "prior-wide", cases)
    const current = await admit(
      root,
      "current-wide",
      cases.map((evalCase) => renamed(evalCase, `z-${evalCase.case_id}`)).reverse(),
    )

    const summary = await summarizeHoldoutExposure(root, {
      binding: { status: "recorded", receipt_digest: current.content_digest },
      runId: current.run_id,
      key: FIXTURE_KEY,
    })

    if (summary.status !== "recorded") throw new Error("expected a recorded summary")
    expect(summary.known_overlap_count).toBe(HOLDOUT_OVERLAP_ROW_LIMIT + 1)
    expect(summary.overlap).toHaveLength(HOLDOUT_OVERLAP_ROW_LIMIT)
    expect(summary.detail_truncated).toBe(true)
    const ids = summary.overlap.map((row) => row.case_id)
    expect(ids).toEqual([...ids].sort())
  })

  it("states the permanent scope in JSON, human output, and report markdown", async () => {
    const fixture = await exposureFixture({
      priors: [{ seed: "prior-a", cases: MATERIAL.slice(0, 1) }],
      current: [renamed(MATERIAL[0], "current-1")],
    })

    const gate = await localRunView(fixture.root, fixture.result, "gate", VIEW_OPTIONS)
    const report = await localRunView(fixture.root, fixture.result, "report", VIEW_OPTIONS)
    const human = renderApplicationCommand(commandResult(gate))

    expect(gate.holdout_exposure).toMatchObject({
      scope: "best_effort_project_local_receipts",
      coverage_limitation: "concurrent_or_untracked_admissions_may_be_absent",
      actual_workload_reads: "not_measured",
      freshness: "not_established",
      independence: "not_established",
      use: "exploratory_advisory",
    })
    for (const text of [human, report.markdown ?? ""]) {
      expect(text).toContain("catastrophe_absence: not measured")
      expect(text).toContain("selection_validity: not measured")
      expect(text).toContain("best-effort and project-local")
      expect(text).toContain("concurrent or untracked admissions may be absent")
      expect(text).toContain("Actual workload reads of released held-out material are not measured")
      expect(text).toContain("freshness and cross-run independence are not established")
      expect(text).toContain(
        "selection_validity is not measured. The gate only records that this run's candidate was predeclared",
      )
    }
    expect(report.markdown).toContain("## Held-out exposure receipts")
    expect(report.markdown).toContain(`- "current-1": ${runDigest("prior-a")}`)
    expect(gate).not.toHaveProperty("merge_authorized")
    expect(JSON.stringify([gate, report, human])).not.toMatch(
      /PRIVATE_(INSTRUCTION|VERIFIER)_CANARY/,
    )
  })

  it("renders not_reached with the same permanent scope and no receipt reads", async () => {
    const root = await projectRoot()
    const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5-receipt", 1), {
      pauseAfterStage: "same_batch",
    })
    const reservation = await reserveFixtureRun(root, plan, cycle, "view-not-reached")
    const result = await publishHistoricalLocalRunResult(
      root,
      {
        schema: "goppi.local_run_result.v3",
        reservation,
        cycle,
        profile: "synthetic_conformance",
        observations: [],
        holdout_exposure: { status: "not_reached" },
      },
      FIXTURE_KEY,
    )

    const view = await localRunView(root, result, "gate", VIEW_OPTIONS)

    expect(view).toMatchObject({
      schema: "goppi.local_run_view.v6",
      holdout_exposure: {
        status: "not_reached",
        scope: "best_effort_project_local_receipts",
        actual_workload_reads: "not_measured",
      },
    })
    expect(renderApplicationCommand(commandResult(view))).toContain(
      "Held-out exposure: not reached",
    )
  })

  it("keeps every measurement and gate byte identical to the equivalent plan v3 cycle", async () => {
    // Receipts sit beside the cycle; measurement claims, including selection_validity when a
    // policy requires it, never see the plan version.
    const v3 = await runFixtureCycle(await projectRoot(), fixtureAuthoring("v5", 1))
    const v4 = await runFixtureCycle(await projectRoot(), fixtureAuthoring("v5-receipt", 1))

    expect(canonicalJson(v4.cycle)).toBe(canonicalJson(v3.cycle))
  })

  it("is accepted by the shared run-query view contract", async () => {
    const fixture = await exposureFixture({
      priors: [{ seed: "prior-a", cases: MATERIAL.slice(0, 1) }],
      current: [renamed(MATERIAL[0], "current-1")],
    })
    const view = await localRunView(fixture.root, fixture.result, "gate", VIEW_OPTIONS)

    expect(
      GetRunResultDataSchema.safeParse({
        schema: "goppi.run_get_result.v1",
        action: "get_run",
        assessment_status: "complete",
        reason_codes: ["run_result_complete"],
        evidence_refs: [],
        next_actions: [],
        required_fields: [],
        requires_user_decision: false,
        storage_state: "complete",
        activity: "unknown",
        view: JSON.parse(JSON.stringify(view)),
      }).success,
    ).toBe(true)
  })
})

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-holdout-view-"))
  roots.add(root)
  return root
}

function renamed(evalCase: ExposureCase | undefined, caseId: string): ExposureCase {
  if (evalCase === undefined) throw new Error("missing fixture material")
  return { ...evalCase, case_id: caseId }
}

function identityFor(seed: string) {
  return {
    run_id: runDigest(seed),
    plan_digest: runDigest(`${seed}-plan`),
    execution_identity_digest: runDigest(`${seed}-execution`),
    approved_draft_digest: runDigest("draft"),
    evalset_digest: runDigest("evalset"),
    assignment_digest: runDigest("assignment"),
    baseline_snapshot_digest: runDigest("baseline"),
    candidate_snapshot_digest: runDigest("candidate"),
    planned_repeats: 1,
  }
}

function admit(
  root: string,
  seed: string,
  cases: readonly ExposureCase[],
  key: Uint8Array = FIXTURE_KEY,
) {
  return admitHoldoutExposure({ projectRoot: root, key, identity: identityFor(seed), cases })
}

async function exposureFixture(input: {
  readonly priors: readonly { readonly seed: string; readonly cases: readonly ExposureCase[] }[]
  readonly current: readonly ExposureCase[]
  readonly root?: string
  readonly key?: Uint8Array
}) {
  const root = input.root ?? (await projectRoot())
  const key = input.key ?? FIXTURE_KEY
  for (const prior of input.priors) await admit(root, prior.seed, prior.cases, key)
  const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5-receipt", 1))
  const reservation = await reserveFixtureRun(root, plan, cycle, "view-current")
  const receipt = await admitHoldoutExposure({
    projectRoot: root,
    key,
    identity: {
      run_id: cycle.run_id,
      plan_digest: reservation.plan_digest,
      execution_identity_digest: reservation.execution_identity_digest,
      approved_draft_digest: plan.approved_draft,
      evalset_digest: runDigest("evalset"),
      assignment_digest: runDigest("assignment"),
      baseline_snapshot_digest: reservation.baseline_snapshot_digest,
      candidate_snapshot_digest: reservation.candidate_snapshot_digest,
      planned_repeats: 1,
    },
    cases: input.current,
  })
  const result = await publishHistoricalLocalRunResult(
    root,
    {
      schema: "goppi.local_run_result.v3",
      reservation,
      cycle,
      profile: "synthetic_conformance",
      observations: [],
      holdout_exposure: { status: "recorded", receipt_digest: receipt.content_digest },
    },
    key,
  )
  return { root, receipt, result }
}

function commandResult(view: unknown) {
  return {
    schema: "goppi.command_result.v1" as const,
    command: "gate" as const,
    status: "success" as const,
    code: "COMMAND_COMPLETED" as const,
    exit_code: 0 as const,
    data: JSON.parse(JSON.stringify(view)),
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
    content_digest: runDigest("command"),
  }
}

describe("plans without holdout exposure never touch exposure receipts", () => {
  it.each([
    ["v5", 1],
    ["v5", 2],
  ] as const)(
    "loads and renders a plan-%s result with %i repeats without a receipt read",
    async (plan, repeats) => {
      const root = await projectRoot()
      const { plan: sealed, cycle } = await runFixtureCycle(root, fixtureAuthoring(plan, repeats), {
        pauseAfterStage: "same_batch",
      })
      const reservation = await reserveFixtureRun(root, sealed, cycle, `legacy-${plan}-${repeats}`)
      const common = {
        reservation,
        cycle,
        profile: "synthetic_conformance" as const,
        observations: [],
      }
      await publishHistoricalLocalRunResult(
        root,
        { schema: "goppi.local_run_result.v4", ...common },
        FIXTURE_KEY,
      )
      // Any receipt read or discovery would fail on a regular file where the receipts root belongs.
      await writeFile(join(root, ".goppi/holdout-exposures"), "not a directory", { mode: 0o600 })
      const inventory = await storageInventory(root)

      const result = await loadLocalRunResult(root, reservation.alias, FIXTURE_KEY)
      const views = []
      if (repeats === 1)
        for (const action of ["measure", "gate", "report"] as const)
          views.push(await localRunView(root, result, action, VIEW_OPTIONS))

      expect(result.schema).toBe("goppi.local_run_result.v4")
      for (const view of views) expect(view).not.toHaveProperty("holdout_exposure")
      expect(await storageInventory(root)).toEqual(inventory)
    },
  )
})

describe("shared run queries for plan-v4 runs", () => {
  it("lists, shows, and renders a verified plan-v4 run through the project integrity key", async () => {
    const root = await projectRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const fixture = await exposureFixture({
      root,
      key,
      priors: [{ seed: "prior-a", cases: MATERIAL.slice(0, 1) }],
      current: [renamed(MATERIAL[0], "current-1")],
    })
    const inventory = await storageInventory(root)

    const listed = await executeReadQuery(root, { action: "list_runs" })
    const shown = await executeReadQuery(root, {
      action: "get_run",
      run_alias: fixture.result.reservation.alias,
    })

    expect(listed.data).toMatchObject({
      assessment_status: "complete",
      items: [{ storage_state: "complete", result_schema: "goppi.local_run_result.v4" }],
    })
    expect(shown).toMatchObject({ merge_authorized: false, revert_authorized: false })
    expect(shown.data).toMatchObject({
      assessment_status: "complete",
      view: {
        schema: "goppi.local_run_view.v6",
        holdout_exposure: { status: "recorded", known_overlap_count: 1 },
      },
    })
    expect(renderApplicationCommand(shown)).toContain("Known exact overlap: 1 of 1 held-out cases")
    const cli = await localRunView(root, fixture.result, "gate", { integrityKey: key })
    expect((shown.data as { view: { holdout_exposure: unknown } }).view.holdout_exposure).toEqual(
      cli.holdout_exposure,
    )
    expect(await storageInventory(root)).toEqual(inventory)
  })

  it("reports a tampered current receipt as an unverifiable stored result", async () => {
    const root = await projectRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const fixture = await exposureFixture({ root, key, priors: [], current: MATERIAL.slice(0, 1) })
    const path = receiptFile(root, fixture.result.cycle.run_id)
    await writeFile(path, (await readFile(path, "utf8")).replace('"held_out"', '"held_in"'))

    const shown = await executeReadQuery(root, {
      action: "get_run",
      run_alias: fixture.result.reservation.alias,
    })

    expect(shown.data).toMatchObject({
      assessment_status: "indeterminate",
      storage_state: "invalid",
      reason_codes: ["run_result_invalid"],
    })
    expect(shown.data).not.toHaveProperty("view")
  })

  it("serves stored CLI views and refuses a broken binding with operator remediation", async () => {
    const root = await projectRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const fixture = await exposureFixture({ root, key, priors: [], current: MATERIAL.slice(0, 1) })
    const port = createLocalDockerCommandPort({
      resolveCredential: async () => {
        throw new Error("stored views never resolve credentials")
      },
    })
    const report = () =>
      port({
        schema: "goppi.command_request.v1",
        command: "report",
        args: ["--run", fixture.result.reservation.alias],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
      })

    await expect(report()).resolves.toMatchObject({
      status: "success",
      data: { schema: "goppi.local_run_view.v6", action: "report" },
    })
    await rm(receiptFile(root, fixture.result.cycle.run_id))

    await expect(report()).resolves.toMatchObject({
      status: "refused",
      data: {
        failure_code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID",
        remediation: expect.stringContaining("Nothing was re-executed"),
      },
    })
  })
})
