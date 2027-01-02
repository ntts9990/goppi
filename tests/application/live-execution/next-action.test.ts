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
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import {
  FOUR_EXPLORE_CASES,
  type PairedOutcome,
  storePairedOutcomeRun,
} from "./paired-outcome-fixtures.js"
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
    const fixture = await storedRun("v5", "pi_1_3_0")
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

  it.each([["v5", "goppi.measurement_policy.v2"]] as const)(
    "points a stored %s disabled-confirmation run to its actual report",
    async (planSchema, policySchema) => {
      const fixture = await storedRun(planSchema)
      expect(fixture.plan.measurement_policy.schema).toBe(policySchema)
      expect(
        MeasurementPolicyV2Schema.parse(fixture.plan.measurement_policy).confirmation.mode,
      ).toBe("disabled")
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
    const pi = await storedRun("v5", "pi_1_3_0")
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

    const synthetic = await storedRun("v5")
    const syntheticView = await localRunView(synthetic.root, synthetic.result, "report")
    expect(syntheticView.limitations).not.toContain(DELEGATION_CONDUCT_EVIDENCE_LIMITATION)
    expect(syntheticView.markdown).not.toContain(DELEGATION_CONDUCT_EVIDENCE_LIMITATION)
  })
})

describe("next action of a run that stopped early", () => {
  const LIMIT = "This run stopped at its approved limit before the comparison was complete."
  const NO_CONCLUSION = "There is no conclusion about the change."
  const DECIDE = "A person must decide whether to start a new run."
  const four = (outcome: PairedOutcome) => [outcome, outcome, outcome, outcome]
  const outcomes = (explore: PairedOutcome) => ({
    same_batch: four(explore),
    held_in: four(explore),
    held_out: ["pass", "pass"] as const,
  })
  const stored = async (
    explore: PairedOutcome,
    options: NonNullable<Parameters<typeof storePairedOutcomeRun>[2]>,
  ) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-next-action-early-"))
    roots.add(root)
    return await storePairedOutcomeRun(root, outcomes(explore), {
      cases: FOUR_EXPLORE_CASES,
      ...options,
    })
  }
  const stop = (
    stage: "same_batch" | "held_in" | "held_out",
    ...hardFailures: ("budget_exceeded" | "evalset_access")[]
  ) => ({ stop: { stage, limitation: "Stopped.", hardFailures } })

  it.each([
    ["before the first pair", "pass", stop("same_batch", "budget_exceeded")],
    ["after losses in same_batch", "worse", stop("held_in", "budget_exceeded")],
    ["after wins in held_in", "better", stop("held_out", "budget_exceeded")],
  ] as const)("says that the limit stopped the run %s", async (_name, explore, options) => {
    const run = await stored(explore, options)
    const next = `${LIMIT} ${NO_CONCLUSION} ${DECIDE}`

    const view = await run.read("gate")
    expect(view).toMatchObject({ classification: "rejected", quality_exit_code: 3 })
    expect(view.next_action).toBe(next)
    expect((await run.read("report")).next_action).toBe(next)
    expect(await run.screen("gate")).toContain(`Next: ${next}\n`)
  })

  it("names the other hard failures of a run that its limit stopped", async () => {
    const run = await stored("better", stop("held_out", "budget_exceeded", "evalset_access"))

    expect((await run.read("gate")).next_action).toBe(
      `${LIMIT} ${NO_CONCLUSION} The run also has other hard failures: inspect them in the report. ${DECIDE}`,
    )
  })

  it.each([
    ["another hard failure", "better", stop("held_out", "evalset_access")],
    ["a decline", "worse", {}],
  ] as const)("still asks for a new proposal after %s", async (_name, explore, options) => {
    const view = await (await stored(explore, options)).read("gate")

    expect(view.classification).toBe("rejected")
    expect(view.next_action).toBe("Inspect the gate reasons in the report and revise the proposal.")
  })

  it("points a run that stopped at same_batch to the evidence that it has", async () => {
    const run = await stored("better", { pauseAfterStage: "same_batch" })
    const view = await run.read("gate")

    expect(view.classification).toBe("screened")
    expect(view.next_action).toBe(
      "Run goppi report --run six --human and review the same_batch evidence. The run stopped there, so it has no held-in evidence.",
    )
    expect(await run.screen("report")).toContain("- same_batch: complete primary 4/4;")
  })

  it("keeps the held-in guidance of a run that stopped at held_in", async () => {
    const run = await stored("better", { pauseAfterStage: "held_in" })

    expect((await run.read("gate")).next_action).toBe(
      "Review held-in evidence, then inspect goppi gate --run six.",
    )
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
