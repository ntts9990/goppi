// Runs the synthetic scenarios of the example RSI gate and compares each answer with the expected
// one. `run-synthetic-example.mjs` is the command; this file only gives the functions.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { evaluateRsiGate, loopView, VERDICT_EXIT_CODES } from "./gate-rules.mjs"
import { SCENARIOS, scenarioInputs } from "./synthetic-scenarios.mjs"

const GATE = fileURLToPath(new URL("./rsi-gate.mjs", import.meta.url))

/** Judges one scenario in this process. */
export function judgeScenario(scenario) {
  const result = evaluateRsiGate(scenarioInputs(scenario))
  return { exitCode: result.exit_code, loopView: loopView(result), result }
}

/**
 * Runs one scenario as a gate runner starts the gate: one process. It gives what the loop and the
 * reviewer receive.
 */
export function runScenario(scenario, directory) {
  const { registrationText, callText } = scenarioInputs(scenario)
  const paths = {
    registration: join(directory, `${scenario.name}.registration.json`),
    call: join(directory, `${scenario.name}.call.json`),
    result: join(directory, `${scenario.name}.result.json`),
  }
  if (registrationText !== null) writeFileSync(paths.registration, registrationText)
  if (callText !== null) writeFileSync(paths.call, callText)
  const gate = spawnSync(
    process.execPath,
    [GATE, "--registration", paths.registration, "--call", paths.call, "--result", paths.result],
    { encoding: "utf8" },
  )
  return {
    exitCode: gate.status,
    stdout: gate.stdout,
    stderr: gate.stderr,
    loopView: JSON.parse(gate.stdout),
    result: JSON.parse(readFileSync(paths.result, "utf8")),
  }
}

/** The differences between what a scenario expects and what the gate gave. Empty: as expected. */
export function scenarioDifferences(scenario, { exitCode, loopView: view, result }) {
  const { expect } = scenario
  const differences = []
  const check = (name, actual, expected) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      differences.push(
        `${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      )
  }
  check("exit code", exitCode, VERDICT_EXIT_CODES[expect.verdict])
  check("loop view verdict", view.verdict, expect.verdict)
  check("loop view reason codes", view.reason_codes, expect.loop_reason_codes)
  check("loop view keys", Object.keys(view), ["schema", "verdict", "reason_codes"])
  check("result verdict", result.verdict, expect.verdict)
  check("result reason codes", result.reason_codes, expect.reason_codes)
  check("human review", result.human_review, "required")
  check("merge authorized", result.merge_authorized, false)
  if (expect.held_out_use !== undefined)
    check("held-out use", result.confirmation.held_out_use, expect.held_out_use)
  return differences
}

/**
 * Gives each scenario to `run` and reports the answers. `passed` is true only when one scenario
 * or more ran and each gave the expected answer. So a run of no scenario is a failure.
 */
export function runScenarios(run, scenarios = SCENARIOS) {
  const lines = []
  let failures = 0
  for (const scenario of scenarios) {
    const outcome = run(scenario)
    const differences = scenarioDifferences(scenario, outcome)
    failures += differences.length === 0 ? 0 : 1
    const mark = differences.length === 0 ? "ok  " : "FAIL"
    lines.push(
      `${mark} ${scenario.name}: exit ${outcome.exitCode}, ${outcome.loopView.verdict} [${outcome.loopView.reason_codes.join(", ")}]`,
      ...differences.map((difference) => `     ${difference}`),
    )
  }
  lines.push(
    `${scenarios.length - failures} of ${scenarios.length} synthetic scenarios gave the expected result.`,
  )
  return {
    scenarios: scenarios.length,
    failures,
    lines,
    passed: scenarios.length > 0 && failures === 0,
  }
}

/** Runs each scenario as one gate process. The exit code is 0 only when the run passed. */
export function runSyntheticExample() {
  const directory = mkdtempSync(join(tmpdir(), "goppi-rsi-gate-example-"))
  try {
    const report = runScenarios((scenario) => runScenario(scenario, directory))
    process.stdout.write(`${report.lines.join("\n")}\n`)
    return report.passed ? 0 : 1
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
