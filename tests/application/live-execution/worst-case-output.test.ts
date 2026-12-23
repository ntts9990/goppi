import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { worstCasePassLimitations } from "../../../src/application/live-execution/criteria.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { MeasurementPolicySchema } from "../../../src/measurement/policy.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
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

describe("worst-case pass limitations", () => {
  it("names the pair count, the probability and the target when the probability is above alpha", () => {
    expect(limitations({}, { held_in: [3], held_out: [5] })).toEqual([
      "With 3 pairs from a random sample of cases, the improvement criterion can pass in up to 14.5% of evaluations when the true improvement is not more than 0.05. The target is 5%.",
      "With 5 pairs from a random sample of cases, the non-inferiority criterion can pass in up to 7.56% of evaluations when the true decrease is 0.1 or more. The target is 5%.",
    ])
  })

  it("stays silent when the probability is at most alpha", () => {
    // 4.98% and 4.35% at 5 and 6 pairs; no table with 1 or 2 pairs passes.
    expect(limitations({}, { held_in: [1, 2, 5, 6], held_out: [1, 2] })).toEqual([])
  })

  it("stays silent below the minimum pairs, where the criterion cannot pass", () => {
    expect(limitations({ minimum_pairs: 4 }, { held_in: [3], held_out: [3] })).toEqual([])
  })

  it("names each pair count once and never rounds a probability down", () => {
    expect(
      limitations({ minimum_meaningful_improvement: 0.1 }, { held_in: [12, 12, 4], held_out: [] }),
    ).toEqual([
      expect.stringMatching(/^With 12 pairs from a random sample of cases, .* up to 5\.08% of/u),
      expect.stringMatching(/^With 4 pairs from a random sample of cases, .* up to 9\.16% of/u),
    ])
  })

  it("says that no value was calculated above the pair limit", () => {
    expect(limitations({}, { held_in: [200, 201], held_out: [] })).toEqual([
      expect.stringMatching(/^With 200 pairs from a random sample of cases, .* up to 5\.89% of/u),
      "The worst-case pass probability of the improvement criterion was not calculated for 201 pairs. The limit is 200 pairs.",
    ])
  })

  it("does not apply the policy v2 calculation to policy v1", () => {
    const policy = MeasurementPolicySchema.parse(fixtureAuthoring("v1", 1).measurement_policy)

    expect(worstCasePassLimitations(policy, { held_in: [3], held_out: [5] })).toEqual([])
  })

  it.each(["cycle", "measure", "gate", "report"] as const)(
    "shows the pair count of a stored run in the human %s output",
    async (action) => {
      const output = await humanOutput(action, 0.05)

      expect(output).toContain(
        "Limitation: With 4 pairs from a random sample of cases, the improvement criterion can pass in up to 7.6% of evaluations when the true improvement is not more than 0.05. The target is 5%.\n",
      )
    },
  )

  it.each(["cycle", "measure", "gate", "report"] as const)(
    "adds nothing to the human %s output when the probability is at most alpha",
    async (action) => {
      const output = await humanOutput(action, 0.3)

      expect(output).toContain("Minimum meaningful improvement: 0.3")
      expect(output).not.toContain("random sample of cases")
    },
  )
})

type FixedHorizon = Readonly<{
  alpha: number
  minimum_meaningful_improvement: number
  non_inferiority_margin: number
  minimum_pairs: number
}>

function policyV2(overrides: Partial<FixedHorizon>) {
  const { measurement_policy: policy } = fixtureAuthoring("v3", 1)
  return MeasurementPolicySchema.parse({
    ...policy,
    fixed_horizon: { ...policy.fixed_horizon, ...overrides },
  })
}

function limitations(
  overrides: Partial<FixedHorizon>,
  pairs: Parameters<typeof worstCasePassLimitations>[1],
) {
  return worstCasePassLimitations(policyV2(overrides), pairs)
}

async function humanOutput(
  action: "cycle" | "measure" | "gate" | "report",
  minimumMeaningfulImprovement: number,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-worst-case-output-"))
  roots.add(root)
  const { plan, cycle } = await runFixtureCycle(root, {
    ...fixtureAuthoring("v3", 1),
    measurement_policy: policyV2({ minimum_meaningful_improvement: minimumMeaningfulImprovement }),
  })
  const reservation = await reserveFixtureRun(root, plan, cycle, "worst-case")
  await publishHistoricalLocalRunResult(
    root,
    {
      schema: "goppi.local_run_result.v1",
      reservation,
      cycle,
      profile: "synthetic_conformance",
      observations: [],
    },
    FIXTURE_KEY,
  )
  const result = await loadLocalRunResult(root, "worst-case", FIXTURE_KEY)
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: action,
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: await localRunView(root, result, action),
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}
