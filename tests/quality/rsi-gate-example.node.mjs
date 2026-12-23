import assert from "node:assert/strict"
import { test } from "node:test"

import { judgeScenario, runScenarios } from "../../examples/rsi-gate/scenario-runner.mjs"

/**
 * The number of synthetic scenarios of the RSI gate example. Change it when you add or remove a
 * scenario. So a scenario cannot leave the example without a change here.
 */
const EXPECTED_SCENARIOS = 194

test("the RSI gate example gives the expected answer for each synthetic scenario", () => {
  const report = runScenarios(judgeScenario)

  assert.equal(report.scenarios, EXPECTED_SCENARIOS)
  assert.equal(
    report.passed,
    true,
    report.lines.filter((line) => !line.startsWith("ok")).join("\n"),
  )
})

test("a run of no scenario and a wrong answer are failures", () => {
  assert.equal(runScenarios(judgeScenario, []).passed, false)
  const wrong = (scenario) => ({ ...judgeScenario(scenario), exitCode: 0 })
  assert.equal(runScenarios(wrong).passed, false)
})
