import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  createLocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../../src/application/live-execution/native-plan.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import { createFixture } from "../cycle-fixtures.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./historical-run-artifacts.js"
import {
  defaultFixtureStageCases,
  FIXTURE_KEY,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
  writeStoredRunProject,
} from "./stored-run-fixtures.js"

const dockerCli = vi.hoisted(() => ({
  resolveDockerExecutable: vi.fn(),
  runDockerCli: vi.fn(),
}))

vi.mock("../../../src/runtime/docker-cli.js", () => dockerCli)

const roots = new Set<string>()
const noCompletedStageNote =
  "Pair and missing counts cover evaluated stages only; no completed stage evidence is included in these counts."

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("stored unavailable execution guidance", () => {
  it("projects authenticated partial results consistently across stored run queries", async () => {
    const fixture = await stoppedRun("runner unavailable", "same_batch")

    const [listed, shown, diagnosed] = await Promise.all([
      executeReadQuery(fixture.root, { action: "list_runs" }),
      executeReadQuery(fixture.root, {
        action: "get_run",
        run_alias: fixture.result.reservation.alias,
      }),
      executeReadQuery(fixture.root, {
        action: "diagnose_run",
        run_alias: fixture.result.reservation.alias,
      }),
    ])

    expect(fixture.result.cycle.classification).toBe("indeterminate")
    expect(fixture.result.cycle.merge_authorized).toBe(false)
    expect(fixture.result.cycle.revert_authorized).toBe(false)
    expect(shown.data).toMatchObject({
      assessment_status: "complete",
      storage_state: "complete",
      view: { classification: "incomplete" },
    })
    expect(diagnosed.data).toMatchObject({
      assessment_status: "complete",
      storage_state: "complete",
    })
    expect(listed.data).toMatchObject({
      assessment_status: "complete",
      items: [{ assessment_status: "complete", storage_state: "complete" }],
    })
    expect.soft(diagnosed.data).toMatchObject({ outcome: { classification: "incomplete" } })
    expect.soft(listed.data).toMatchObject({ items: [{ classification: "incomplete" }] })
    expect.soft(renderApplicationCommand(diagnosed)).toContain("classification incomplete")
  })

  it.each(["runner", "verifier"] as const)(
    "renders fixed %s recovery guidance and the zero-evaluated-stage note",
    async (subject) => {
      const fixture = await stoppedRun(`${subject} unavailable`, "same_batch")
      const guidance = `The ${subject} did not yield a usable execution result. Check local Docker daemon access, the configured Docker executable and sealed image availability; runtime or storage failures may also require inspection. After resolving the cause, run a new alias.`
      const storedPath = join(
        fixture.root,
        ".goppi/runs",
        fixture.result.cycle.run_id.slice(7),
        "local-result.json",
      )
      const before = await readFile(storedPath)
      const inventory = (await readdir(join(fixture.root, ".goppi"), { recursive: true })).sort()

      const cycle = await localRunView(fixture.root, fixture.result, "cycle")
      const gate = await localRunView(fixture.root, fixture.result, "gate")
      const report = await localRunView(fixture.root, fixture.result, "report")

      expect(report.markdown).toContain("- Sealed cycle classification: **indeterminate**")
      expect(report.markdown).toContain("- Local execution evidence classification: **incomplete**")

      for (const view of [cycle, gate, report]) {
        expect(view).toMatchObject({
          classification: "incomplete",
          quality_exit_code: 2,
          accounting: { paired: 0, missing: 0 },
        })
        expect(view.limitations).toContain(guidance)
        expect(view.limitations).toContain(noCompletedStageNote)
        expect(view).not.toHaveProperty("merge_authorized")
        expect(view).not.toHaveProperty("revert_authorized")
      }
      for (const [command, view] of [
        ["cycle", cycle],
        ["gate", gate],
      ] as const) {
        const human = renderApplicationCommand(commandResult(command, view))
        expect(human).toContain(`Limitation: ${guidance}`)
        expect(human).toContain(`Limitation: ${noCompletedStageNote}`)
        expect(human).toContain("incomplete (command completed; quality exit 2)")
      }
      const markdown = renderApplicationCommand(commandResult("report", report))
      expect(markdown).toContain(`- Limitation: ${guidance}`)
      expect(markdown).toContain(`- Limitation: ${noCompletedStageNote}`)
      expect(markdown).toContain("- Merge authorized: **false**")
      expect(markdown).toContain("- Revert authorized: **false**")
      expect(await readFile(storedPath)).toEqual(before)
      expect((await readdir(join(fixture.root, ".goppi"), { recursive: true })).sort()).toEqual(
        inventory,
      )
    },
  )

  it("omits the zero-evaluated-stage note when an earlier stage was evaluated", async () => {
    const fixture = await stoppedRun("runner unavailable", "held_in")
    const view = await localRunView(fixture.root, fixture.result, "report")

    expect(view.classification).toBe("incomplete")
    expect(view.quality_exit_code).toBe(2)
    expect(view.accounting.paired).toBeGreaterThan(0)
    expect(view.limitations).toContain(
      "The runner did not yield a usable execution result. Check local Docker daemon access, the configured Docker executable and sealed image availability; runtime or storage failures may also require inspection. After resolving the cause, run a new alias.",
    )
    expect(view.limitations).not.toContain(noCompletedStageNote)
    expect(view.markdown).not.toContain(noCompletedStageNote)
  })

  it("keeps arbitrary private stop text out of JSON, human output and Markdown", async () => {
    const canary = "PRIVATE_UNAVAILABLE_CAUSE_CANARY"
    const fixture = await stoppedRun(canary, "same_batch")
    const cycle = await localRunView(fixture.root, fixture.result, "cycle")
    const report = await localRunView(fixture.root, fixture.result, "report")
    const human = renderApplicationCommand(commandResult("cycle", cycle))
    const markdown = renderApplicationCommand(commandResult("report", report))

    expect(JSON.stringify([cycle, report, human, markdown])).not.toContain(canary)
    expect(JSON.stringify([cycle, report, human, markdown])).not.toContain(
      "did not yield a usable execution result",
    )
    expect(cycle.limitations).not.toContain(noCompletedStageNote)
  })

  it("guides a stored native partial result through local process recovery without Docker", async () => {
    const fixture = await stoppedNativeRun("runner unavailable")
    expect(fixture.result.backend).toBe("native")
    expect(fixture.result.reservation.backend).toBe("native")
    const storedPath = join(
      fixture.root,
      ".goppi/runs",
      fixture.result.cycle.run_id.slice(7),
      "local-result.json",
    )
    const before = await readFile(storedPath)
    const inventory = (await readdir(join(fixture.root, ".goppi"), { recursive: true })).sort()

    const cycle = await localRunView(fixture.root, fixture.result, "cycle")
    const gate = await localRunView(fixture.root, fixture.result, "gate")
    const report = await localRunView(fixture.root, fixture.result, "report")

    for (const view of [cycle, gate, report]) {
      expect(view).toMatchObject({
        classification: "incomplete",
        quality_exit_code: 2,
        accounting: { paired: 0, missing: 0 },
      })
      expect(view.limitations).toContain(
        "The runner did not yield a usable execution result. Check the local native process command and executable access; runtime or storage failures may also require inspection. After resolving the cause, run a new alias.",
      )
      expect(view.limitations).toContain(noCompletedStageNote)
      expect(view.limitations.join("\n")).not.toMatch(/Docker|image availability|daemon access/i)
    }
    expect(dockerCli.resolveDockerExecutable).not.toHaveBeenCalled()
    expect(dockerCli.runDockerCli).not.toHaveBeenCalled()
    expect(await readFile(storedPath)).toEqual(before)
    expect((await readdir(join(fixture.root, ".goppi"), { recursive: true })).sort()).toEqual(
      inventory,
    )
  })
})

async function stoppedRun(limitation: string, stage: "same_batch" | "held_in") {
  const root = await mkdtemp(join(tmpdir(), "goppi-unavailable-guidance-"))
  roots.add(root)
  const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", 1), {
    stop: { stage, limitation },
  })
  const alias = `stopped-${stage}`
  const key = await loadLocalIntegrityKey(root, { create: true })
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
  return { root, result: await loadLocalRunResult(root, alias, key) }
}

async function stoppedNativeRun(limitation: string) {
  const root = await mkdtemp(join(tmpdir(), "goppi-native-unavailable-guidance-"))
  roots.add(root)
  const fixture = createFixture(root)
  const { cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", 1), {
    stop: { stage: "same_batch", limitation },
  })
  const { content_digest: _gateDigest, ...gatePolicy } = fixture.ports.context.gatePolicy
  const plan = await storeLocalNativeCyclePlan(
    root,
    createLocalNativeCyclePlan(
      {
        schema: "goppi.local_native_cycle_plan_authoring.v2",
        backend: "native",
        plan_id: "native-unavailable-guidance",
        approved_draft: "approved-cases",
        proposal: "candidate-edit",
        runner: {
          profile: "deterministic_node_conformance",
          executable: { path: process.execPath, content_digest: nativeDigest },
          profile_identity_digest: nativeDigest,
          ordinary_environment_names: [],
          credential_environment_names: [],
        },
        verifier: {
          executable: { path: process.execPath, content_digest: nativeDigest },
          profile_identity_digest: nativeDigest,
          argv: ["-e", "process.exit(0)"],
          protocol: "json_stdio_v2",
        },
        resources: {
          workload_timeout_ms: 10_000,
          termination_grace_ms: 100,
          stdout_bytes: 65_536,
          stderr_bytes: 65_536,
        },
        repeats: 1,
        measurement_policy: fixture.ports.context.measurementPolicy,
        gate_policy: gatePolicy,
      },
      {
        forSelfImprovementGate: true,
        approvedDraftDigest: fixture.input.approved_draft_digest,
        proposalDigest: (await writeStoredRunProject(root)).proposal.content_digest,
        stageCases: defaultFixtureStageCases(),
      },
    ),
    { forSelfImprovementGate: true },
  )
  const alias = "native-unavailable"
  const { reservation } = await publishHistoricalLocalRunReservation(
    root,
    createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      backend: "native",
      alias,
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
      backend: "native",
      reservation,
      cycle,
      profile: "synthetic_conformance",
      observations: [],
    },
    FIXTURE_KEY,
  )
  return { root, result: await loadLocalRunResult(root, alias, FIXTURE_KEY) }
}

const nativeDigest = `sha256:${"a".repeat(64)}`

function commandResult(command: "cycle" | "gate" | "report", view: unknown) {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command,
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data: view,
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}
