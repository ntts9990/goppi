import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { recordFixtureGate } from "./live-execution/plan-version-fixtures.js"

const runDirectoryOpenRace = vi.hoisted(() => ({
  beforeOpen: undefined as undefined | ((path: string) => Promise<void>),
}))
const runDirectoryIdentityRace = vi.hoisted(() => ({
  beforeRecheck: undefined as undefined | ((path: string) => Promise<void>),
  matchingCalls: 0,
  intercepted: false,
}))
const runResultPresenceRace = vi.hoisted(() => ({
  path: undefined as string | undefined,
  interceptions: 0,
}))
const runListBudgetFault = vi.hoisted(() => ({
  alias: undefined as string | undefined,
  interceptions: 0,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    opendir: (...args: Parameters<typeof actual.opendir>) => {
      const beforeOpen = runDirectoryOpenRace.beforeOpen
      if (beforeOpen === undefined) return actual.opendir(...args)
      return beforeOpen(String(args[0])).then(() => actual.opendir(...args))
    },
  }
})

vi.mock("../../src/project/file-descriptors.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/file-descriptors.js")>()
  return {
    ...actual,
    async openNonBlockingNoFollow(path: string | URL) {
      const target = runResultPresenceRace.path
      if (target !== undefined && String(path) === target) {
        runResultPresenceRace.path = undefined
        await unlink(target)
        runResultPresenceRace.interceptions += 1
      }
      return actual.openNonBlockingNoFollow(path)
    },
  }
})

vi.mock("../../src/project/private-filesystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/private-filesystem.js")>()
  return {
    ...actual,
    async verifyCanonicalDirectory(...args: Parameters<typeof actual.verifyCanonicalDirectory>) {
      const path = String(args[0])
      if (path.endsWith("/.goppi/runs/by-alias")) {
        runDirectoryIdentityRace.matchingCalls += 1
        if (runDirectoryIdentityRace.matchingCalls === 2) {
          const beforeRecheck = runDirectoryIdentityRace.beforeRecheck
          if (beforeRecheck !== undefined) {
            runDirectoryIdentityRace.intercepted = true
            runDirectoryIdentityRace.beforeRecheck = undefined
            await beforeRecheck(path)
          }
        }
      }
      return actual.verifyCanonicalDirectory(...args)
    },
  }
})

vi.mock("../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/artifacts.js")>()
  return {
    ...actual,
    async readProjectFile(...args: Parameters<typeof actual.readProjectFile>) {
      if (
        runListBudgetFault.alias !== undefined &&
        String(args[1]) === `.goppi/runs/by-alias/${runListBudgetFault.alias}.json`
      ) {
        runListBudgetFault.alias = undefined
        runListBudgetFault.interceptions += 1
        throw new actual.ProjectReadBudgetExceededError()
      }
      return actual.readProjectFile(...args)
    },
  }
})

vi.mock("../../src/application/live-execution/run-view.js", async () => {
  const { LOCAL_RUN_QUALITY_EXIT_CODES } = await import(
    "../../src/application/local-run-classification.js"
  )
  const oldView = (
    result: import("../../src/application/live-execution/run-store.js").LocalRunResult,
  ) => ({
    schema: "goppi.local_run_view.v6",
    action: "gate",
    run_id: result.cycle.run_id,
    run_alias: result.reservation.alias,
    command_completed: true,
    classification: result.cycle.classification,
    quality_exit_code: LOCAL_RUN_QUALITY_EXIT_CODES[result.cycle.classification],
    observed_change: "unchanged",
    comparison_result: "unchanged",
    comparison_result_reason: "no_observed_difference",
    hard_failures: [],
    evidence_scope: {
      schema: "goppi.local_evidence_scope.v1",
      subject: {
        run_id: result.cycle.run_id,
        reservation_digest: result.reservation.content_digest,
        cycle_digest: result.cycle.content_digest,
        result_payload_digest: result.authentication_tag,
      },
      result_authentication: "checked",
      stages: [],
      producer_origin: "not_established",
      limits: {
        verifier_validity: "not_established",
        statistical_independence: "not_established",
        operator_independence: "not_established",
        container_identity_separation: "not_compared",
      },
    },
    accounting: {
      paired: 0,
      missing: 0,
      effects: [],
      cost: { status: "not_measured" },
      duration: { status: "not_measured" },
    },
    limitations: [],
    next_action: "Human review required.",
  })
  return {
    localRunView: vi.fn(
      async (
        _root: string,
        result: import("../../src/application/live-execution/run-store.js").LocalRunResult,
      ) => oldView(result),
    ),
    loadAuthenticatedLocalRunView: vi.fn(
      async (
        root: string,
        alias: string,
        _action: string,
        options: {
          readBudget?: import("../../src/project/artifacts.js").ReadProjectByteBudget
        } = {},
      ) => {
        const { loadLocalIntegrityKey } = await import(
          "../../src/application/live-execution/integrity-key.js"
        )
        const { loadLocalRunResult } = await import(
          "../../src/application/live-execution/run-store.js"
        )
        const key = await loadLocalIntegrityKey(root, {
          create: false,
          ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
        })
        const result = await loadLocalRunResult(root, alias, key, {
          ...(options.readBudget === undefined ? {} : { readBudget: options.readBudget }),
        })
        return { result, view: oldView(result) }
      },
    ),
  }
})

import { ApplicationCommandResultSchema } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { initializeProject } from "../../src/application/init.js"
import { baselineFailureSource } from "../../src/application/live-execution/baseline-failure-source-binding.js"
import { initLocalExample } from "../../src/application/live-execution/example.js"
import { FIXED_PROGRAM_VERSION } from "../../src/application/live-execution/fixed-program-version.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import * as inventoryPresence from "../../src/application/live-execution/inventory-presence.js"
import { createLocalRunInventoryPresenceMarker } from "../../src/application/live-execution/inventory-presence.js"
import {
  createLocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../src/application/live-execution/native-plan.js"
import { calculateLocalNativeRequiredRuns } from "../../src/application/live-execution/native-preparation.js"
import { createPairedTrajectoryAdmission } from "../../src/application/live-execution/paired-trajectory-store.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../src/application/live-execution/plan.js"
import { importLocalProposal } from "../../src/application/live-execution/proposal-import.js"
import * as repeatReplay from "../../src/application/live-execution/repeat-replay.js"
import {
  calculateLocalRunReservationCoreDigest,
  createLocalRunReservation,
  reserveLocalRun,
  storeLocalRunResult,
} from "../../src/application/live-execution/run-store.js"
import { executeReadQuery } from "../../src/application/run-query.js"
import { RunListResultDataSchema } from "../../src/application/usability-contracts.js"
import {
  calculatePairedTrajectoryPolicyDigest,
  createPairedTrajectoryRetentionPolicy,
} from "../../src/binding/paired-trajectory.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../src/evalset/local-authoring.js"
import { developmentStageCaseIds } from "../../src/evalset/stage-partition.js"
import { ProjectReadBudgetExceededError, readProjectFile } from "../../src/project/artifacts.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./live-execution/historical-run-artifacts.js"
import {
  fixtureAuthoring,
  fixtureRunId,
  reserveFixtureRun,
  runFixtureCycle,
  storeFixtureNativePlan,
  storeFixturePlan,
} from "./live-execution/stored-run-fixtures.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  runDirectoryOpenRace.beforeOpen = undefined
  runDirectoryIdentityRace.beforeRecheck = undefined
  runDirectoryIdentityRace.matchingCalls = 0
  runDirectoryIdentityRace.intercepted = false
  runResultPresenceRace.path = undefined
  runResultPresenceRace.interceptions = 0
  runListBudgetFault.alias = undefined
  runListBudgetFault.interceptions = 0
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("shared read queries", () => {
  it("reports a missing project without writing anything", async () => {
    const root = await temporaryRoot()
    const before = await stat(root)

    const result = await executeReadQuery(root, { action: "inspect_project" })

    expect(ApplicationCommandResultSchema.parse(result).data).toMatchObject({
      project: { state: "missing" },
      read_tools_ready: true,
      execution_readiness: "unknown",
      capabilities: { evaluation_available: false },
    })
    expect((await stat(root)).mtimeMs).toBe(before.mtimeMs)
    expect((await executeReadQuery(root, { action: "list_runs" })).data).toMatchObject({
      items: [],
      next_actions: [],
    })
  })

  it("guides an initialized empty project without claiming execution readiness", async () => {
    const root = await temporaryRoot()
    await mkdir(join(root, "harness"))
    await initializeProject(root, "harness")
    const configPath = join(root, ".goppi/config.json")
    const before = await stat(configPath)

    const project = await executeReadQuery(root, { action: "inspect_project" })
    const runs = await executeReadQuery(root, { action: "list_runs" })

    expect(project.data).toMatchObject({
      project: { state: "initialized" },
      execution_readiness: "unknown",
      next_actions: [{ action: "list_runs", arguments: {} }],
    })
    expect(runs.data).toMatchObject({
      assessment_status: "complete",
      items: [],
      next_actions: [{ action: "try", arguments: {} }],
      requires_user_decision: true,
    })
    expect((await stat(configPath)).mtimeMs).toBe(before.mtimeMs)
  })

  it.each([
    ["deleted empty directory", false, "delete"],
    ["renamed populated directory", true, "rename"],
    ["replaced populated directory", true, "replace"],
  ] as const)(
    "does not report a complete empty inventory when an observed run directory is %s before open",
    async (_scenario, hasRun, action) => {
      const root = await temporaryRoot()
      await mkdir(join(root, "harness"))
      await initializeProject(root, "harness")
      if (hasRun) await publishHistoricalLocalRunReservation(root, reservation("historical-run"))
      else await mkdir(join(root, ".goppi/runs/by-alias"), { recursive: true, mode: 0o700 })
      let intercepted = false
      runDirectoryOpenRace.beforeOpen = async (path) => {
        if (!path.endsWith("/.goppi/runs/by-alias")) return
        intercepted = true
        if (action === "delete") await rm(path, { recursive: true })
        else {
          await rename(path, `${path}-moved`)
          if (action === "replace") await mkdir(path, { mode: 0o700 })
        }
      }

      const listed = ApplicationCommandResultSchema.parse(
        await executeReadQuery(root, { action: "list_runs" }),
      )
      expect(intercepted).toBe(true)
      expect(listed.data).toMatchObject({
        assessment_status: "indeterminate",
        reason_codes: ["run_inventory_unavailable"],
        items: [],
        next_actions: [],
        requires_user_decision: false,
      })
    },
  )

  it("does not paginate aliases from a directory replaced after enumeration", async () => {
    const root = await temporaryRoot()
    await publishHistoricalLocalRunReservation(root, reservation("a-run"))
    await publishHistoricalLocalRunReservation(root, reservation("z-run"))
    runDirectoryIdentityRace.beforeRecheck = async (path) => {
      await rename(path, `${path}-moved`)
      await mkdir(path, { mode: 0o700 })
    }

    const listed = ApplicationCommandResultSchema.parse(
      await executeReadQuery(root, { action: "list_runs", limit: 1 }),
    )
    expect(runDirectoryIdentityRace.intercepted).toBe(true)
    expect(listed.data).toMatchObject({
      assessment_status: "indeterminate",
      reason_codes: ["run_inventory_unavailable"],
      items: [],
      next_actions: [],
    })
    expect(listed.data).not.toHaveProperty("next_cursor")
  })

  it.each(["list_runs", "get_run", "diagnose_run"] as const)(
    "does not publish a complete run when its result disappears after the positive presence check (%s)",
    async (action) => {
      const root = await temporaryRoot()
      const alias = `read-loss-${action}`
      const { resultPath } = await createStoredDockerRun(root, alias)
      const existingResult = await stat(resultPath)
      expect(existingResult.size).toBeGreaterThan(0)
      runResultPresenceRace.path = resultPath
      const query =
        action === "list_runs"
          ? await executeReadQuery(root, { action })
          : await executeReadQuery(root, { action, run_alias: alias })

      expect(runResultPresenceRace.interceptions, JSON.stringify(query.data)).toBe(1)
      expect(runResultPresenceRace.path).toBeUndefined()
      await expect(stat(resultPath)).rejects.toMatchObject({ code: "ENOENT" })

      if (action === "list_runs") {
        expect(query.data).toMatchObject({
          assessment_status: "complete",
          next_actions: [],
          items: [
            {
              run_alias: alias,
              storage_state: "invalid",
              assessment_status: "indeterminate",
              reason_codes: ["run_result_invalid"],
            },
          ],
        })
        const item = RunListResultDataSchema.parse(query.data).items[0]
        expect(item).not.toHaveProperty("classification")
        expect(item).not.toHaveProperty("result_schema")
      } else {
        expect(query.data).toMatchObject({
          storage_state: "invalid",
          assessment_status: "indeterminate",
          reason_codes: ["run_result_invalid"],
          next_actions: [],
          requires_user_decision: false,
        })
        expect(query.data).not.toHaveProperty("view")
        if (action === "diagnose_run") expect(query.data).not.toHaveProperty("outcome")
      }
    },
  )

  it("does not suggest a first run for invalid or incomplete project state", async () => {
    const invalidRoot = await temporaryRoot()
    await mkdir(join(invalidRoot, "harness"))
    await initializeProject(invalidRoot, "harness")
    await writeFile(join(invalidRoot, ".goppi/config.json"), "{}\n")
    const invalid = await executeReadQuery(invalidRoot, { action: "list_runs" })
    expect(invalid.data).toMatchObject({ next_actions: [], requires_user_decision: false })

    const incompleteRoot = await temporaryRoot()
    await mkdir(join(incompleteRoot, "harness"))
    await initializeProject(incompleteRoot, "harness")
    await mkdir(join(incompleteRoot, ".goppi/runs/by-alias"), { recursive: true, mode: 0o700 })
    await writeFile(join(incompleteRoot, ".goppi/runs/by-alias/invalid alias.json"), "{}\n", {
      mode: 0o600,
    })
    const incomplete = await executeReadQuery(incompleteRoot, { action: "list_runs" })
    expect(incomplete.data).toMatchObject({
      assessment_status: "indeterminate",
      next_actions: [],
      requires_user_decision: false,
    })
  })

  it("does not turn a stale list cursor into first-use guidance", async () => {
    const root = await temporaryRoot()
    await mkdir(join(root, "harness"))
    await initializeProject(root, "harness")
    await publishHistoricalLocalRunReservation(root, reservation("a-run"))
    await publishHistoricalLocalRunReservation(root, reservation("z-run"))
    const first = RunListResultDataSchema.parse(
      (await executeReadQuery(root, { action: "list_runs", limit: 1 })).data,
    )
    if (first.next_cursor === undefined) throw new Error("fixture needs a second page")
    await Promise.all(
      ["a-run", "z-run"].map((alias) => rm(join(root, `.goppi/runs/by-alias/${alias}.json`))),
    )

    const stale = await executeReadQuery(root, {
      action: "list_runs",
      cursor: first.next_cursor,
    })
    expect(stale.data).toMatchObject({
      items: [],
      next_actions: [],
      requires_user_decision: false,
    })
  })

  it("lists reserved runs in stable pages and never claims liveness", async () => {
    const root = await temporaryRoot()
    await publishHistoricalLocalRunReservation(root, reservation("z-run"))
    await publishHistoricalLocalRunReservation(root, reservation("a-run"))

    const first = await executeReadQuery(root, { action: "list_runs", limit: 1 })
    const firstData = RunListResultDataSchema.parse(first.data)
    expect(firstData.items).toEqual([
      expect.objectContaining({
        run_alias: "a-run",
        storage_state: "reserved",
        assessment_status: "indeterminate",
        activity: "unknown",
        reason_codes: ["activity_unknown", "inventory_coverage_unavailable", "run_unfinished"],
      }),
    ])
    expect(firstData.next_cursor).toEqual(expect.any(String))

    const second = await executeReadQuery(root, {
      action: "list_runs",
      limit: 1,
      cursor: firstData.next_cursor,
    })
    expect(second.data).toMatchObject({ items: [{ run_alias: "z-run" }] })
  })

  it("returns a retryable cursor when one listed run exhausts the shared read budget", async () => {
    const root = await temporaryRoot()
    for (const alias of ["a-run", "b-run", "c-run"])
      await publishHistoricalLocalRunReservation(root, reservation(alias))
    runListBudgetFault.alias = "b-run"

    const first = RunListResultDataSchema.parse(
      (await executeReadQuery(root, { action: "list_runs" })).data,
    )
    expect(runListBudgetFault.interceptions).toBe(1)
    expect(first).toMatchObject({
      assessment_status: "indeterminate",
      reason_codes: ["query_read_budget_exceeded"],
      next_actions: [{ action: "list_runs" }],
    })
    expect(first.items.map((item) => item.run_alias)).toEqual(["a-run"])
    expect(first.next_cursor).toEqual(expect.any(String))

    const second = RunListResultDataSchema.parse(
      (await executeReadQuery(root, { action: "list_runs", cursor: first.next_cursor })).data,
    )
    expect(second.items.map((item) => item.run_alias)).toEqual(["b-run", "c-run"])

    runListBudgetFault.alias = "a-run"
    const firstOversized = RunListResultDataSchema.parse(
      (await executeReadQuery(root, { action: "list_runs" })).data,
    )
    expect(firstOversized.items).toMatchObject([
      { run_alias: "a-run", reason_codes: ["query_read_budget_exceeded"] },
    ])
    expect(firstOversized.next_cursor).toEqual(expect.any(String))
    const afterOversized = RunListResultDataSchema.parse(
      (await executeReadQuery(root, { action: "list_runs", cursor: firstOversized.next_cursor }))
        .data,
    )
    expect(afterOversized.items.map((item) => item.run_alias)).toEqual(["b-run", "c-run"])
  })

  it.each(["v1", "v2"] as const)(
    "refuses resultless historical %s reservations without inventory coverage",
    async (version) => {
      const root = await temporaryRoot()
      const reserved =
        version === "v1" ? reservation("historical-v1") : reservationV2("historical-v2")
      await publishHistoricalLocalRunReservation(root, reserved)

      const [list, get, diagnostic, state] = await Promise.all([
        executeReadQuery(root, { action: "list_runs" }),
        executeReadQuery(root, { action: "get_run", run_alias: reserved.alias }),
        executeReadQuery(root, { action: "diagnose_run", run_alias: reserved.alias }),
        executeReadQuery(root, { action: "get_execution_state", run_alias: reserved.alias }),
      ])
      const refusal = {
        storage_state: "reserved",
        assessment_status: "indeterminate",
        activity: "unknown",
        reason_codes: ["activity_unknown", "inventory_coverage_unavailable", "run_unfinished"],
      }
      expect(list.data).toMatchObject({ items: [refusal] })
      for (const result of [get, diagnostic])
        expect(result.data).toMatchObject({
          ...refusal,
          next_actions: [],
          requires_user_decision: false,
        })
      expect(state.data).toMatchObject({
        result_record: "unfinished",
        resume_possible: "unknown",
        decision: null,
        activity: "unknown",
      })
      expect(renderApplicationCommand(get)).toContain("cannot safely be resumed")
    },
  )

  it.each(["v1", "v2"] as const)(
    "keeps authenticated sealed historical %s results complete",
    async (version) => {
      const root = await temporaryRoot()
      const key = await loadLocalIntegrityKey(root, { create: true })
      const authoring = fixtureAuthoring("v5", 1)
      const { plan, cycle } = await runFixtureCycle(root, authoring)
      const reserved =
        version === "v1"
          ? reservation("sealed-v1", cycle.run_id, plan.content_digest)
          : reservationV2(
              "sealed-v2",
              cycle.run_id,
              (await storeFixtureNativePlan(root, authoring)).content_digest,
            )
      await publishHistoricalLocalRunReservation(root, reserved)
      await publishHistoricalLocalRunResult(
        root,
        {
          schema: "goppi.local_run_result.v1",
          ...(version === "v2" ? { backend: "native" as const } : {}),
          reservation: reserved,
          cycle,
          profile: "synthetic_conformance",
          observations: [],
        },
        key,
      )

      const get = await executeReadQuery(root, { action: "get_run", run_alias: reserved.alias })
      const state = await executeReadQuery(root, {
        action: "get_execution_state",
        run_alias: reserved.alias,
      })
      expect(get.data).toMatchObject({
        storage_state: "complete",
        assessment_status: "complete",
        reason_codes: ["run_result_complete"],
      })
      expect(state.data).toMatchObject({
        result_record: "complete",
        resume_possible: "not_applicable",
      })
    },
  )

  it.each(["absent", "malformed", "incomplete"] as const)(
    "refuses a resultless v3 reservation with %s inventory evidence",
    async (variant) => {
      const root = await temporaryRoot()
      const reserved = reservationV3("future-run")
      const key =
        variant === "incomplete" ? await loadLocalIntegrityKey(root, { create: true }) : undefined
      await writeImmutableProjectJson(root, ".goppi/runs/by-alias/future-run.json", reserved)
      if (variant !== "absent") {
        const runDirectory = join(root, `.goppi/runs/${reserved.run_id.slice(7)}`)
        await mkdir(runDirectory, { recursive: true, mode: 0o700 })
        if (key !== undefined) {
          for (const name of ["docker-observations", "transport-waits"])
            await mkdir(join(runDirectory, name), { mode: 0o700 })
        }
        const marker =
          key === undefined
            ? "{"
            : JSON.stringify(createLocalRunInventoryPresenceMarker(reserved, key, null))
        await writeFile(join(runDirectory, "inventory-presence.json"), marker, { mode: 0o600 })
      }
      // Malformed key material cannot justify a resume action.
      if (variant === "malformed") {
        await mkdir(join(root, ".goppi/local-integrity"), { recursive: true, mode: 0o700 })
        await writeFile(join(root, ".goppi/local-integrity/key.json"), "{", { mode: 0o600 })
      }

      const [list, get, diagnostic, state] = await Promise.all([
        executeReadQuery(root, { action: "list_runs" }),
        executeReadQuery(root, { action: "get_run", run_alias: reserved.alias }),
        executeReadQuery(root, { action: "diagnose_run", run_alias: reserved.alias }),
        executeReadQuery(root, { action: "get_execution_state", run_alias: reserved.alias }),
      ])
      const quarantine = {
        storage_state: "reserved",
        assessment_status: "indeterminate",
        activity: "unknown",
        reason_codes: ["activity_unknown", "inventory_coverage_unavailable", "run_unfinished"],
      }
      expect(list.data).toMatchObject({ items: [quarantine] })
      expect(get.data).toMatchObject({
        ...quarantine,
        next_actions: [],
        requires_user_decision: false,
      })
      expect(diagnostic.data).toMatchObject({
        ...quarantine,
        next_actions: [],
        requires_user_decision: false,
      })
      expect(state.data).toMatchObject({
        result_record: "unfinished",
        resume_possible: "unknown",
        decision: null,
        fresh_attempts_started: 0,
        activity: "unknown",
        cleanup_state: "unknown",
        may_have_charged: "possible",
      })
      const human = renderApplicationCommand(get)
      expect(human).toContain("cannot safely be resumed")
      expect(human).toContain(".goppi")
      expect(human).toContain("possible prior charges")
      expect(human).not.toContain("before deciding whether to resume")
      expect(human).not.toContain("goppi run evaluate")
    },
  )

  it("admits a resultless v3 reservation only with a marker and three private directories", async () => {
    const root = await temporaryRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const reserved = reservationV3("resumable-v3")
    await recordFixtureGate(root, "docker", reserved.plan_digest)
    await reserveLocalRun(root, reserved, key, null)
    const marker = `.goppi/runs/${reserved.run_id.slice(7)}/inventory-presence.json`

    const [list, get, diagnostic, state] = await Promise.all([
      executeReadQuery(root, { action: "list_runs" }),
      executeReadQuery(root, { action: "get_run", run_alias: reserved.alias }),
      executeReadQuery(root, { action: "diagnose_run", run_alias: reserved.alias }),
      executeReadQuery(root, { action: "get_execution_state", run_alias: reserved.alias }),
    ])
    const unfinished = {
      storage_state: "reserved",
      assessment_status: "unfinished",
      activity: "unknown",
      reason_codes: ["activity_unknown", "run_unfinished"],
    }
    expect(list.data).toMatchObject({ items: [unfinished] })
    for (const result of [get, diagnostic]) {
      expect(result.data).toMatchObject({
        ...unfinished,
        evidence_refs: expect.arrayContaining([marker]),
        next_actions: [
          {
            action: "evaluate",
            arguments: { plan: reserved.plan_digest, run_alias: reserved.alias },
          },
        ],
        requires_user_decision: true,
      })
    }
    expect(state.data).toMatchObject({
      result_record: "unfinished",
      resume_possible: "requires_validation",
      decision: null,
      fresh_attempts_started: 0,
      activity: "unknown",
    })
    expect(renderApplicationCommand(get)).toContain("goppi cycle --docker-plan")
    expect(renderApplicationCommand(get)).toContain("assessment unfinished; activity unknown")
    expect(renderApplicationCommand(get)).not.toContain("stored result complete")
  })

  it("offers a new alias, never a resume, for a run that other fixed programs began", async () => {
    const root = await temporaryRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const reserved = reservationV3("changed-program")
    await recordFixtureGate(root, "docker", reserved.plan_digest)
    await reserveLocalRun(root, reserved, key, FIXED_PROGRAM_VERSION + 1)
    const marker = `.goppi/runs/${reserved.run_id.slice(7)}/inventory-presence.json`

    const [list, get, diagnostic, state] = await Promise.all([
      executeReadQuery(root, { action: "list_runs" }),
      executeReadQuery(root, { action: "get_run", run_alias: reserved.alias }),
      executeReadQuery(root, { action: "diagnose_run", run_alias: reserved.alias }),
      executeReadQuery(root, { action: "get_execution_state", run_alias: reserved.alias }),
    ])
    const changed = {
      storage_state: "reserved",
      assessment_status: "unfinished",
      activity: "unknown",
      reason_codes: ["activity_unknown", "run_fixed_program_changed", "run_unfinished"],
    }
    expect(list.data).toMatchObject({ items: [changed] })
    for (const result of [get, diagnostic]) {
      expect(result.data).toMatchObject({
        ...changed,
        evidence_refs: expect.arrayContaining([marker]),
        next_actions: [{ action: "edit_input", arguments: { field: "run_alias" } }],
        requires_user_decision: false,
      })
    }
    expect(state.data).toMatchObject({ result_record: "unfinished", resume_possible: "no" })
    expect(renderApplicationCommand(get)).not.toContain("goppi cycle --docker-plan")
  })

  it("does not relabel an unexpected presence-verifier fault as missing coverage", async () => {
    const root = await temporaryRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const reserved = reservationV3("unexpected-verifier-fault")
    await reserveLocalRun(root, reserved, key, null)
    const probe = vi
      .spyOn(inventoryPresence, "verifyLocalRunInventoryPresence")
      .mockRejectedValue(new Error("INJECTED_UNEXPECTED_PRESENCE_FAULT"))
    try {
      await expect(
        executeReadQuery(root, { action: "get_run", run_alias: reserved.alias }),
      ).rejects.toThrow("INJECTED_UNEXPECTED_PRESENCE_FAULT")
    } finally {
      probe.mockRestore()
    }
  })

  it("projects an authenticated sealed v4 result before consulting lost live inventory", async () => {
    const root = await temporaryRoot()
    const { reserved, runDirectory } = await createStoredDockerRun(root, "sealed-v4")
    for (const name of [
      "docker-observations",
      "transport-waits",
      "resume-replays",
      "inventory-presence.json",
    ])
      await rm(join(runDirectory, name), { recursive: true, force: true })

    const [list, get, diagnostic, state] = await Promise.all([
      executeReadQuery(root, { action: "list_runs" }),
      executeReadQuery(root, { action: "get_run", run_alias: reserved.alias }),
      executeReadQuery(root, { action: "diagnose_run", run_alias: reserved.alias }),
      executeReadQuery(root, { action: "get_execution_state", run_alias: reserved.alias }),
    ])
    expect(list.data).toMatchObject({
      items: [
        {
          run_alias: reserved.alias,
          storage_state: "complete",
          assessment_status: "complete",
          result_schema: "goppi.local_run_result.v4",
          reason_codes: ["run_result_complete"],
        },
      ],
    })
    expect(get.data).toMatchObject({
      storage_state: "complete",
      assessment_status: "complete",
      reason_codes: ["run_result_complete"],
      next_actions: [{ action: "review_result", arguments: { run_alias: reserved.alias } }],
    })
    expect(diagnostic.data).toMatchObject({
      storage_state: "complete",
      assessment_status: "complete",
      outcome: { result_schema: "goppi.local_run_result.v4" },
    })
    expect(state.data).toMatchObject({
      result_record: "complete",
      resume_possible: "not_applicable",
    })
    const completedActivity =
      "activity unknown (stored result complete; process state not observed)"
    for (const result of [list, get, diagnostic]) {
      expect(renderApplicationCommand(result)).toContain(completedActivity)
    }
  })

  it("does not let an unknown entry strand valid paginated aliases", async () => {
    const root = await temporaryRoot()
    await publishHistoricalLocalRunReservation(root, reservation("a-run"))
    await publishHistoricalLocalRunReservation(root, reservation("z-run"))
    await writeFile(join(root, ".goppi/runs/by-alias/not an alias.json"), "{}\n", {
      mode: 0o600,
    })

    const result = await executeReadQuery(root, { action: "list_runs", limit: 1 })

    expect(result.data).toMatchObject({
      assessment_status: "indeterminate",
      reason_codes: ["run_directory_entry_invalid"],
    })
    expect(result.data).toHaveProperty("next_cursor")
  })

  it("returns reservation-only, missing, and corrupt states as data", async () => {
    const root = await temporaryRoot()
    await publishHistoricalLocalRunReservation(root, reservation("reserved"))

    expect(
      (await executeReadQuery(root, { action: "get_run", run_alias: "reserved" })).data,
    ).toMatchObject({
      storage_state: "reserved",
      assessment_status: "indeterminate",
      activity: "unknown",
      reason_codes: ["activity_unknown", "inventory_coverage_unavailable", "run_unfinished"],
    })
    expect(
      (await executeReadQuery(root, { action: "get_run", run_alias: "absent" })).data,
    ).toMatchObject({
      storage_state: "missing",
      reason_codes: ["run_not_found"],
    })

    const path = join(root, ".goppi/runs/by-alias/reserved.json")
    await writeFile(path, "{broken\n")
    expect(
      (await executeReadQuery(root, { action: "get_run", run_alias: "reserved" })).data,
    ).toMatchObject({
      storage_state: "invalid",
      reason_codes: ["run_reservation_invalid"],
    })
    expect((await executeReadQuery(root, { action: "list_runs" })).data).toMatchObject({
      items: [
        expect.objectContaining({
          run_alias: "reserved",
          storage_state: "invalid",
          reason_codes: ["run_reservation_invalid"],
        }),
      ],
    })
  })

  it("attributes a bad result path to the result instead of the reservation", async () => {
    const root = await temporaryRoot()
    await publishHistoricalLocalRunReservation(root, reservation("bad-result-path"))
    await writeFile(join(root, `.goppi/runs/${DIGEST.slice(7)}`), "{}\n", { mode: 0o600 })

    expect((await executeReadQuery(root, { action: "list_runs" })).data).toMatchObject({
      items: [expect.objectContaining({ reason_codes: ["run_result_invalid"] })],
    })
    expect(
      (await executeReadQuery(root, { action: "get_run", run_alias: "bad-result-path" })).data,
    ).toMatchObject({ storage_state: "invalid", reason_codes: ["run_result_invalid"] })
  })

  it("reports oversized reservations distinctly in list and detail queries", async () => {
    const root = await temporaryRoot()
    await publishHistoricalLocalRunReservation(root, reservation("oversized"))
    await writeFile(join(root, ".goppi/runs/by-alias/oversized.json"), " ".repeat(65 * 1024))

    expect((await executeReadQuery(root, { action: "list_runs" })).data).toMatchObject({
      items: [expect.objectContaining({ reason_codes: ["artifact_too_large"] })],
    })
    expect(
      (await executeReadQuery(root, { action: "get_run", run_alias: "oversized" })).data,
    ).toMatchObject({ storage_state: "invalid", reason_codes: ["artifact_too_large"] })
  })

  it("loads a completed authenticated result through the existing view", async () => {
    const root = await temporaryRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", 1))
    const { reservation: reserved } = await publishHistoricalLocalRunReservation(
      root,
      reservation("complete", cycle.run_id, plan.content_digest),
    )
    await publishHistoricalLocalRunResult(
      root,
      {
        schema: "goppi.local_run_result.v1",
        reservation: reserved,
        cycle,
        profile: "synthetic_conformance",
        observations: [],
      },
      key,
    )

    const result = await executeReadQuery(root, { action: "get_run", run_alias: "complete" })
    const explicitDefault = await executeReadQuery(root, {
      action: "get_run",
      run_alias: "complete",
      include_attempts: false,
    })

    expect(result.data).toMatchObject({
      schema: "goppi.run_get_result.v1",
      storage_state: "complete",
      assessment_status: "complete",
      activity: "unknown",
      view: { run_alias: "complete", run_id: cycle.run_id },
      // A stored result is the finished state: re-evaluating it would spend budget for nothing,
      // so the resume suggestion is withdrawn along with the decision it demanded.
      next_actions: [{ action: "review_result", arguments: { run_alias: "complete" } }],
      requires_user_decision: false,
    })
    expect(explicitDefault).toEqual(result)
    expect(result.data).not.toHaveProperty("attempt_diagnostics")
    const completedActivity =
      "activity unknown (stored result complete; process state not observed)"
    expect(renderApplicationCommand(result)).toContain(completedActivity)

    expect(
      (
        await executeReadQuery(root, {
          action: "get_run",
          run_alias: "complete",
          include_attempts: true,
        })
      ).data,
    ).toMatchObject({
      schema: "goppi.run_get_result.v2",
      storage_state: "complete",
      attempt_diagnostics: {
        schema: "goppi.run_attempt_diagnostics.v1",
        status: "not_applicable",
      },
    })

    expect(
      (await executeReadQuery(root, { action: "get_execution_state", run_alias: "complete" })).data,
    ).toMatchObject({
      result_record: "complete",
      decision: cycle.classification,
      fresh_attempts_started: 0,
      activity: "unknown",
    })

    const resultPath = join(root, `.goppi/runs/${cycle.run_id.slice(7)}/local-result.json`)
    await writeFile(resultPath, "{broken\n")
    expect(
      (await executeReadQuery(root, { action: "get_run", run_alias: "complete" })).data,
    ).toMatchObject({
      storage_state: "invalid",
      assessment_status: "indeterminate",
      reason_codes: ["run_result_invalid"],
    })
  })

  it("adds unavailable attempt diagnostics only to opted-in unavailable results", async () => {
    const root = await temporaryRoot()

    const defaultResult = await executeReadQuery(root, {
      action: "get_run",
      run_alias: "absent",
    })
    const optedIn = await executeReadQuery(root, {
      action: "get_run",
      run_alias: "absent",
      include_attempts: true,
    })

    expect(defaultResult.data).toMatchObject({ schema: "goppi.run_get_result.v1" })
    expect(defaultResult.data).not.toHaveProperty("attempt_diagnostics")
    expect(optedIn.data).toMatchObject({
      schema: "goppi.run_get_result.v2",
      storage_state: "missing",
      reason_codes: ["run_not_found"],
      attempt_diagnostics: {
        schema: "goppi.run_attempt_diagnostics.v1",
        status: "unavailable",
      },
    })
    await expect(
      executeReadQuery(root, {
        action: "get_execution_state",
        run_alias: "absent",
        include_attempts: true,
      }),
    ).rejects.toThrow()
    await expect(
      executeReadQuery(root, {
        action: "get_run",
        run_alias: "absent",
        include_attempts: "true",
      }),
    ).rejects.toThrow()
  })

  it("projects authenticated native results from the already loaded result", async () => {
    const root = await temporaryRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const authoring = fixtureAuthoring("v5", 1)
    const { cycle } = await runFixtureCycle(root, authoring)
    const nativePlan = await storeFixtureNativePlan(root, authoring)
    const { reservation: reserved } = await publishHistoricalLocalRunReservation(
      root,
      reservation("native-complete", cycle.run_id, nativePlan.content_digest, "native"),
    )
    await publishHistoricalLocalRunResult(
      root,
      {
        schema: "goppi.local_run_result.v1",
        backend: "native",
        reservation: reserved,
        cycle,
        profile: "synthetic_conformance",
        observations: [],
      },
      key,
    )

    const result = await executeReadQuery(root, {
      action: "get_run",
      run_alias: "native-complete",
      include_attempts: true,
    })
    expect(result.data).toMatchObject({
      schema: "goppi.run_get_result.v2",
      storage_state: "complete",
      attempt_diagnostics: {
        status: "available",
        scope: "authenticated_retained_receipt_observations",
        operations: {
          runner: { recorded_receipt_count: 0 },
          verifier: { recorded_receipt_count: 0 },
        },
        evaluated_evidence: { status: "available" },
      },
    })
    const human = renderApplicationCommand(result)
    expect(human).toContain(
      "Attempt diagnostics: authenticated retained receipt observations; recorded process facts only.",
    )
    expect(human).toContain("Runner recorded receipts: 0; terminal facts")
    expect(human).toContain("Verifier recorded receipts: 0; terminal facts")
    expect(human).toContain("Evaluated evidence missing units:")
    expect(human).not.toContain("verifier verdict")
  })

  it("does not mark a repeated result complete when referenced evidence is unavailable", async () => {
    const root = await temporaryRoot()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", 2))
    const reserved = await reserveFixtureRun(root, plan, cycle, "repeated-missing-reference")
    await publishHistoricalLocalRunResult(
      root,
      {
        schema: "goppi.local_run_result.v2",
        reservation: reserved,
        cycle,
        profile: "synthetic_conformance",
        observations: [],
      },
      key,
    )
    const missing = Object.assign(new Error("missing repeated evidence"), { code: "ENOENT" })
    vi.spyOn(repeatReplay, "verifyLocalRepeatedEvidence").mockRejectedValueOnce(missing)

    expect((await executeReadQuery(root, { action: "list_runs" })).data).toMatchObject({
      items: [
        expect.objectContaining({
          run_alias: "repeated-missing-reference",
          storage_state: "invalid",
          reason_codes: ["run_result_unavailable"],
        }),
      ],
    })
  })

  it("rejects malformed cursors and reports missing plans without execution", async () => {
    const root = await temporaryRoot()
    await expect(
      executeReadQuery(root, { action: "list_runs", cursor: "not-json" }),
    ).rejects.toThrow("RUN_CURSOR_INVALID")

    const result = await executeReadQuery(root, { action: "validate_plan", plan: DIGEST })
    expect(result.data).toMatchObject({
      action: "validate_plan",
      requested_plan: DIGEST,
      valid: false,
      assessment_status: "unavailable",
      reason_codes: ["plan_unavailable"],
      next_actions: [{ action: "edit_input", arguments: { field: "plan" } }],
      required_fields: [],
      requires_user_decision: false,
    })
  })

  it("validates current proposal binding and detects a stale harness", async () => {
    const fixture = await storedPlanFixture(1, "equal")

    expect(
      (await executeReadQuery(fixture.root, { action: "validate_plan", plan: fixture.planDigest }))
        .data,
    ).toMatchObject({
      valid: true,
      reason_codes: ["plan_valid"],
      resolved_plan_digest: fixture.planDigest,
      next_actions: [
        {
          action: "evaluate",
          arguments: {
            plan: fixture.planDigest,
            run_alias: `run-${fixture.planDigest.slice("sha256:".length)}`,
          },
        },
      ],
      required_fields: [],
      requires_user_decision: true,
      execution_readiness: "unknown",
    })

    await writeFile(join(fixture.root, fixture.targetPath), "changed outside proposal\n")
    expect(
      (await executeReadQuery(fixture.root, { action: "validate_plan", plan: fixture.planDigest }))
        .data,
    ).toMatchObject({ valid: false, reason_codes: ["plan_proposal_invalid"] })
  })

  it("keeps a single-repeat low budget advisory but rejects repeated execution", async () => {
    const single = await storedPlanFixture(1, "over")
    const repeated = await storedPlanFixture(2, "over")

    expect(
      (await executeReadQuery(single.root, { action: "validate_plan", plan: single.planDigest }))
        .data,
    ).toMatchObject({
      valid: true,
      checks: expect.arrayContaining([
        expect.objectContaining({ code: "rollout_budget", status: "advisory" }),
      ]),
    })
    expect(
      (
        await executeReadQuery(repeated.root, {
          action: "validate_plan",
          plan: repeated.planDigest,
        })
      ).data,
    ).toMatchObject({ valid: false, reason_codes: ["plan_rollout_budget_invalid"] })
  })

  it("rejects an under-budget single-repeat native plan", async () => {
    const native = await storedNativePlanFixture("under")

    expect(
      (await executeReadQuery(native.root, { action: "validate_plan", plan: native.planDigest }))
        .data,
    ).toMatchObject({
      valid: false,
      reason_codes: ["plan_rollout_budget_invalid"],
      checks: expect.arrayContaining([
        expect.objectContaining({ code: "rollout_budget", status: "fail" }),
      ]),
    })
  })

  it("guides a valid native plan with the sealed digest and default run alias", async () => {
    const native = await storedNativePlanFixture("valid")

    expect(
      (await executeReadQuery(native.root, { action: "validate_plan", plan: native.planDigest }))
        .data,
    ).toMatchObject({
      valid: true,
      resolved_plan_digest: native.planDigest,
      next_actions: [
        {
          action: "evaluate",
          arguments: {
            plan: native.planDigest,
            run_alias: `run-${native.planDigest.slice("sha256:".length)}`,
          },
        },
      ],
      required_fields: [],
      requires_user_decision: true,
      execution_readiness: "unknown",
    })
  })

  it("refuses an oversized query artifact before reading it", async () => {
    const root = await temporaryRoot()
    const configPath = join(root, ".goppi/config.json")
    await publishHistoricalLocalRunReservation(root, reservation("creates-layout"))
    await writeFile(configPath, "x".repeat(65 * 1024), { mode: 0o600 })

    const result = await executeReadQuery(root, { action: "inspect_project" })

    expect(result.data).toMatchObject({
      project: { state: "invalid" },
      reason_codes: ["artifact_too_large", "project_invalid"],
    })
    expect((await readFile(configPath)).byteLength).toBe(65 * 1024)
  })

  it("charges a shared byte budget across opened artifact handles", async () => {
    const root = await temporaryRoot()
    await publishHistoricalLocalRunReservation(root, reservation("budgeted"))
    const path = ".goppi/runs/by-alias/budgeted.json"
    const bytes = (await stat(join(root, path))).size
    const budget = { remainingBytes: bytes }

    await expect(readProjectFile(root, path, { maxBytes: 64 * 1024, budget })).resolves.toContain(
      "budgeted",
    )
    await expect(
      readProjectFile(root, path, { maxBytes: 64 * 1024, budget }),
    ).rejects.toBeInstanceOf(ProjectReadBudgetExceededError)
  })

  it.each([
    ["native", ".goppi/native-plans", "goppi.local_native_cycle_plan.v1"],
    ["docker", ".goppi/docker-plans", "goppi.local_docker_cycle_plan.v3"],
    ["docker", ".goppi/docker-plans", "goppi.local_docker_cycle_plan.v4"],
  ] as const)(
    "refuses a resultless v3 reservation referencing removed %s plan %s across show, state, diagnose, and list",
    async (backend, planDir, schema) => {
      const root = await temporaryRoot()
      const key = await loadLocalIntegrityKey(root, { create: true })
      const planDigest = `sha256:${"7".repeat(64)}`
      await mkdir(join(root, planDir), { recursive: true, mode: 0o700 })
      await writeFile(
        join(root, planDir, `${planDigest.slice("sha256:".length)}.json`),
        `${JSON.stringify({ schema, content_digest: planDigest })}\n`,
        { mode: 0o600 },
      )
      const reserved = createLocalRunReservation({
        schema: "goppi.local_run_reservation.v3",
        backend,
        alias: "removed-plan-reserved",
        plan_digest: planDigest,
        execution_identity_digest: DIGEST,
        run_id: `sha256:${"8".repeat(64)}`,
        workspace_namespace: "b".repeat(64),
        baseline_snapshot_digest: DIGEST,
        candidate_snapshot_digest: DIGEST,
        result_contract: {
          schema: "goppi.local_run_result.v4",
          holdout_exposure: "prohibited",
        },
      })
      if (reserved.schema !== "goppi.local_run_reservation.v3")
        throw new Error("expected v3 reservation")
      await reserveLocalRun(root, reserved, key, null)

      const remediation = "Read the run with goppi 0.0.6. For a new test, write a new plan."
      for (const action of ["get_run", "get_execution_state", "diagnose_run"] as const) {
        const response = await executeReadQuery(root, {
          action,
          run_alias: "removed-plan-reserved",
        })
        expect(response, action).toMatchObject({
          status: "refused",
          code: "COMMAND_INPUT_INVALID",
          exit_code: 3,
          data: {
            failure_code: "VERSION_NOT_READ",
            remediation,
          },
        })
      }

      const listed = await executeReadQuery(root, { action: "list_runs" })
      expect(listed).toMatchObject({
        status: "success",
        exit_code: 0,
        data: {
          items: [
            {
              run_alias: "removed-plan-reserved",
              run_id: reserved.run_id,
              storage_state: "invalid",
              assessment_status: "indeterminate",
              activity: "unknown",
              reason_codes: ["VERSION_NOT_READ"],
              remediation,
            },
          ],
        },
      })
    },
  )
})

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-read-query-"))
  roots.add(root)
  return root
}

/**
 * A run stored as a current goppi stores one: reserved first, then its cycle run in the same
 * project, which leaves the plan, stage artifacts and evidence beside the result.
 */
async function createStoredDockerRun(root: string, alias: string) {
  const key = await loadLocalIntegrityKey(root, { create: true })
  const authoring = fixtureAuthoring("v5", 1)
  const planned = await storeFixturePlan(root, authoring)
  const reserved = reservationV3(alias, await fixtureRunId(root, planned), planned.content_digest)
  await reserveLocalRun(root, reserved, key, null)
  const { cycle } = await runFixtureCycle(root, authoring)
  if (cycle.run_id !== reserved.run_id) throw new Error("the cycle ran under another run id")
  const runDirectory = join(await realpath(root), `.goppi/runs/${reserved.run_id.slice(7)}`)
  const resultPath = join(runDirectory, "local-result.json")
  await storeLocalRunResult(
    root,
    {
      schema: "goppi.local_run_result.v4",
      backend: "docker",
      reservation: reserved,
      cycle,
      profile: "synthetic_conformance",
      observations: [],
    },
    key,
  )
  return { reserved, runDirectory, resultPath }
}

function reservation(alias: string, runId = DIGEST, planDigest = DIGEST, backend?: "native") {
  return createHistoricalLocalRunReservation({
    schema: "goppi.local_run_reservation.v1",
    ...(backend === undefined ? {} : { backend }),
    alias,
    plan_digest: planDigest,
    execution_identity_digest: DIGEST,
    run_id: runId,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
  })
}

function reservationV2(alias: string, runId = DIGEST, planDigest = DIGEST) {
  const core = {
    backend: "native" as const,
    alias,
    plan_digest: planDigest,
    execution_identity_digest: DIGEST,
    run_id: runId,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
  }
  const retentionPolicy = createPairedTrajectoryRetentionPolicy(6)
  return createHistoricalLocalRunReservation({
    schema: "goppi.local_run_reservation.v2",
    ...core,
    trajectory_admission: createPairedTrajectoryAdmission(
      {
        cycle_run_id: runId,
        plan_digest: planDigest,
        execution_identity_digest: DIGEST,
        core_reservation_digest: calculateLocalRunReservationCoreDigest(core),
        capture_profile: "native_pi_1_3_lifecycle.v1",
        planned_repeat_count: 1,
        planned_unit_count: 6,
        retention_policy: retentionPolicy,
        policy_digest: calculatePairedTrajectoryPolicyDigest(retentionPolicy),
      },
      new Uint8Array(32).fill(7),
    ),
  })
}

function reservationV3(alias: string, runId = DIGEST, planDigest = DIGEST) {
  const reserved = createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    for_self_improvement_gate: true,
    backend: "docker",
    alias,
    plan_digest: planDigest,
    execution_identity_digest: DIGEST,
    run_id: runId,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
    result_contract: {
      schema: "goppi.local_run_result.v4",
      holdout_exposure: "prohibited",
    },
  })
  if (reserved.schema !== "goppi.local_run_reservation.v3")
    throw new Error("expected v3 reservation")
  return reserved
}

async function storedPlanFixture(repeats: 1 | 2, budgetKind: "equal" | "over") {
  const root = await temporaryRoot()
  const paths = (await initLocalExample(root, { scenario: "better" })).paths
  const evalsetSpec = JSON.parse(await readFile(join(root, paths.evalset_authoring), "utf8"))
  const authored = await authorLocalEvalset(root, evalsetSpec, {
    hasEarlierDraft: async () => false,
  })
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "read-query-reviewer",
    decided_at: "2026-09-11T10:00:00.000Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: evalsetSpec.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
  })
  const requiredRuns = approved.partition.assignments.length * 2 * repeats
  const proposalSpec = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
  const proposal = await importLocalProposal(
    root,
    {
      ...proposalSpec,
      rollout_budget: {
        ...proposalSpec.rollout_budget,
        max_runs: budgetKind === "equal" ? requiredRuns : requiredRuns - 1,
      },
    },
    baselineFailureSource,
  )
  if (proposal.kind !== "proposal") throw new Error("fixture proposal declined")
  const authoring = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
  const plan = createLocalDockerCyclePlan(
    repeats === 1
      ? authoring
      : {
          ...authoring,
          schema: "goppi.local_docker_cycle_plan_authoring.v5",
          repeats,
          measurement_policy: { ...authoring.measurement_policy, expected_repeats: repeats },
        },
    {
      forSelfImprovementGate: true,
      approvedDraftDigest: authored.draft.content_digest,
      proposalDigest: proposal.artifact.content_digest,
      stageCases: developmentStageCaseIds(approved.partition),
    },
  )
  await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
  return {
    root,
    planDigest: plan.content_digest,
    targetPath: proposal.artifact.target.path,
  }
}

async function storedNativePlanFixture(budgetKind: "valid" | "under") {
  const root = await temporaryRoot()
  const paths = (await initLocalExample(root, { scenario: "better" })).paths
  const evalsetSpec = JSON.parse(await readFile(join(root, paths.evalset_authoring), "utf8"))
  const authored = await authorLocalEvalset(root, evalsetSpec, {
    hasEarlierDraft: async () => false,
  })
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "native-query-reviewer",
    decided_at: "2026-10-11T00:00:00.000Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: evalsetSpec.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
  })
  const proposalSpec = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
  const proposal = await importLocalProposal(
    root,
    {
      ...proposalSpec,
      rollout_budget: {
        ...proposalSpec.rollout_budget,
        max_runs:
          calculateLocalNativeRequiredRuns(approved.partition.assignments, 1) -
          (budgetKind === "valid" ? 0 : 1),
      },
    },
    baselineFailureSource,
  )
  if (proposal.kind !== "proposal") throw new Error("fixture proposal declined")
  const authoring = JSON.parse(await readFile(join(root, paths.native_plan_authoring), "utf8"))
  const plan = createLocalNativeCyclePlan(authoring, {
    forSelfImprovementGate: true,
    approvedDraftDigest: authored.draft.content_digest,
    proposalDigest: proposal.artifact.content_digest,
    stageCases: developmentStageCaseIds(approved.partition),
  })
  await storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: true })
  return { root, planDigest: plan.content_digest }
}
