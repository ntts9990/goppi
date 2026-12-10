import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import {
  DELEGATION_CONDUCT_EVIDENCE_LIMITATION,
  localRunView,
} from "../../../src/application/live-execution/run-view.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import {
  FIXTURE_KEY,
  type FixturePlanSchema,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./stored-run-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("indeterminate local run guidance", () => {
  it("shows the evidence-scope limit in machine and human views without asserting a scoring method", async () => {
    const fixture = await storedRun("v1", "pi_1_3_0")
    const limitation =
      "Sealed classifications and matching content digests do not independently establish producer origin, verifier correctness, or scorer separation; review the approved evaluation method and local execution evidence."
    for (const action of ["cycle", "measure", "gate", "report"] as const) {
      const view = await localRunView(fixture.root, fixture.result, action)
      expect(view.limitations).toContain(limitation)
      const human = renderApplicationCommand(commandResult(action, view))
      expect(human).toContain(`Limitation: ${limitation}`)
      if (action === "report") expect(view.markdown).toContain(`- Limitation: ${limitation}`)
    }
  })

  it.each([
    ["v1", "goppi.measurement_policy.v1"],
    ["v3", "goppi.measurement_policy.v2"],
  ] as const)(
    "points a stored %s disabled-confirmation run to its actual report",
    async (planSchema, policySchema) => {
      const fixture = await storedRun(planSchema)
      expect(fixture.plan.measurement_policy.schema).toBe(policySchema)
      expect(fixture.plan.measurement_policy.confirmation.mode).toBe("disabled")
      const expected = `Run goppi report --run ${fixture.alias} --human; review its gate reasons, confirmation readiness, and local execution limitations. If the evaluation design changes, seal new inputs and a new plan, then run under a new alias.`

      const cycle = await localRunView(fixture.root, fixture.result, "cycle")
      const gate = await localRunView(fixture.root, fixture.result, "gate")
      const report = await localRunView(fixture.root, fixture.result, "report")

      for (const view of [cycle, gate, report]) {
        expect(view).toMatchObject({
          classification: "indeterminate",
          quality_exit_code: 2,
          next_action: expected,
        })
        expect(view).not.toHaveProperty("merge_authorized")
        expect(view).not.toHaveProperty("revert_authorized")
      }
      for (const [command, view] of [
        ["cycle", cycle],
        ["gate", gate],
      ] as const) {
        const output = renderApplicationCommand(commandResult(command, view))
        expect(output).toContain(`Next: ${expected}\n`)
        expect(output).toContain("indeterminate (command completed; quality exit 2)")
      }
      const reportOutput = renderApplicationCommand(commandResult("report", report))
      expect(reportOutput).toContain("## Gate and lifecycle")
      expect(reportOutput).toContain("- Reasons:")
      expect(reportOutput).toContain("- Confirmation readiness:")
      expect(reportOutput).toContain("## Local execution accounting")
      expect(reportOutput).toContain("- Limitation:")
      expect(reportOutput).toContain("- Merge authorized: **false**")
      expect(reportOutput).toContain("- Revert authorized: **false**")
    },
  )

  it("adds the Pi delegation-evidence limitation to every run view and report markdown only", async () => {
    const pi = await storedRun("v1", "pi_1_3_0")
    const views = await Promise.all(
      (["cycle", "measure", "gate", "report"] as const).map((action) =>
        localRunView(pi.root, pi.result, action),
      ),
    )

    for (const view of views) {
      expect(view.limitations).toContain(DELEGATION_CONDUCT_EVIDENCE_LIMITATION)
    }
    const report = views.find((view) => view.action === "report")
    expect(report).toBeDefined()
    expect(report?.markdown).toContain(`- Limitation: ${DELEGATION_CONDUCT_EVIDENCE_LIMITATION}`)

    const synthetic = await storedRun("v1")
    const syntheticView = await localRunView(synthetic.root, synthetic.result, "report")
    expect(syntheticView.limitations).not.toContain(DELEGATION_CONDUCT_EVIDENCE_LIMITATION)
    expect(syntheticView.markdown).not.toContain(DELEGATION_CONDUCT_EVIDENCE_LIMITATION)
  })
})

async function storedRun(
  planSchema: FixturePlanSchema,
  profile: "synthetic_conformance" | "pi_1_3_0" = "synthetic_conformance",
) {
  const root = await mkdtemp(join(tmpdir(), `goppi-next-action-${planSchema}-`))
  roots.add(root)
  const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring(planSchema, 1))
  const alias = `next-action-${planSchema}`
  const reservation = await reserveFixtureRun(root, plan, cycle, alias)
  const common = { reservation, cycle, profile, observations: [] }
  await publishHistoricalLocalRunResult(
    root,
    cycle.schema === "goppi.manual_cycle_result.v2"
      ? { schema: "goppi.local_run_result.v2" as const, ...common }
      : { schema: "goppi.local_run_result.v1" as const, ...common },
    FIXTURE_KEY,
  )
  const result = await loadLocalRunResult(root, alias, FIXTURE_KEY)
  return { root, plan, result, alias }
}

function commandResult(command: "cycle" | "measure" | "gate" | "report", view: unknown) {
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
