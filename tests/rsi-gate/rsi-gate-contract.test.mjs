import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, describe, expect, it } from "vitest"
import { z } from "zod"

import {
  readConfirmationEvidenceDesign,
  syntheticConfirmationEvidenceDesign,
} from "../../examples/rsi-gate/confirmation-evidence-design.mjs"
import {
  CONTRACT_DOCUMENT_URL,
  CONTRACT_TABLES,
  callsInBudget,
  replaceContractTables,
} from "../../examples/rsi-gate/contract-tables.mjs"
import {
  COMPARISON_REASONS,
  CONCLUSION_TABLE,
  CONDITION_RULES,
  CONTRACT_SCHEMA_URL,
  conforms,
  DEFAULT_COMPARISON_DESIGN,
  DEFAULT_SIGNIFICANCE_BUDGET,
  evaluateRsiGate,
  FALSE_PASS_ASSUMPTION,
  FALSE_PASS_TABLE,
  INDEPENDENT_CHECK_ITEMS,
  loopView,
  MINIMUM_PAIRS,
  REJECTION_REASONS,
  REVIEW_FACTS,
  REVIEW_REASONS,
  SEALED_EVIDENCE_REJECTED,
  SEALED_REJECTION_REASONS,
  SETUP_REJECTION_REASONS,
} from "../../examples/rsi-gate/gate-rules.mjs"
import { evidenceFromGoppiOutput } from "../../examples/rsi-gate/goppi-output.mjs"
import { judgeScenario, runScenario } from "../../examples/rsi-gate/scenario-runner.mjs"
import {
  baseCall,
  baseRegistration,
  SCENARIOS,
  scenarioInputs,
} from "../../examples/rsi-gate/synthetic-scenarios.mjs"
import { HumanLocalRunViewSchema } from "../../src/application/command-presentation.ts"
import {
  LOCAL_RUN_COMPARISON_RESULT_REASONS,
  LOCAL_RUN_QUALITY_EXIT_CODES,
  LocalRunComparisonResultSchema,
} from "../../src/application/local-run-classification.ts"
import { tangoScoreInterval } from "../../src/measurement/fixed-horizon.ts"
import { worstCasePassProbability } from "../../src/measurement/tango-worst-case.ts"

const EXAMPLE_DIRECTORY = fileURLToPath(new URL("../../examples/rsi-gate/", import.meta.url))
const contract = JSON.parse(readFileSync(CONTRACT_SCHEMA_URL, "utf8"))
const contractDocument = readFileSync(CONTRACT_DOCUMENT_URL, "utf8")
/** The text of the contract document with each line break as one space. */
const contractText = contractDocument.replace(/\s+/gu, " ")
const percent = (value) => `${(value * 100).toFixed(1)}%`
/** A second reader of the contract schema, so that the example does not check itself. */
const reader = (name) =>
  z.fromJSONSchema(
    name === undefined ? contract : { $ref: `#/$defs/${name}`, $defs: contract.$defs },
  )
const ResultSchema = reader()
const LoopViewSchema = reader("loop_view")
const RegistrationSchema = reader("registration")
const CallSchema = reader("call")

const EvidenceSchema = reader("call_evidence")

const evaluate = (scenario) => evaluateRsiGate(scenarioInputs(scenario))
/** Judges the base registration with a changed call. */
const judge = (change, registration = baseRegistration()) => {
  const call = baseCall()
  change(call)
  return evaluateRsiGate({
    registrationText: JSON.stringify(registration),
    callText: JSON.stringify(call),
  })
}
const scenario = (name) => {
  const found = SCENARIOS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no synthetic scenario ${name}`)
  return found
}
const rejectedScenarios = SCENARIOS.filter((candidate) => candidate.expect.verdict === "rejected")
const reviewScenarios = SCENARIOS.filter((candidate) => candidate.expect.verdict !== "rejected")
const constants = (name) => contract.$defs[name].oneOf.map((entry) => entry.const)
const directory = mkdtempSync(join(tmpdir(), "goppi-rsi-gate-test-"))

afterAll(() => {
  rmSync(directory, { recursive: true, force: true })
})

describe("RSI gate example", () => {
  it("passes each synthetic scenario when a loop calls it as a process", () => {
    const run = spawnSync(
      process.execPath,
      [join(EXAMPLE_DIRECTORY, "run-synthetic-example.mjs")],
      {
        encoding: "utf8",
      },
    )

    expect(run.stdout).toContain(
      `${SCENARIOS.length} of ${SCENARIOS.length} synthetic scenarios gave the expected result.`,
    )
    expect(run.stdout).not.toContain("FAIL")
    expect(run.status).toBe(0)
  })

  it.each(SCENARIOS)("gives $expect.verdict for $name", (candidate) => {
    const result = evaluate(candidate)
    const view = loopView(result)

    expect(result.verdict).toBe(candidate.expect.verdict)
    expect(result.reason_codes).toEqual(candidate.expect.reason_codes)
    expect(view.reason_codes).toEqual(candidate.expect.loop_reason_codes)
    expect(result.exit_code).toBe(candidate.expect.verdict === "rejected" ? 3 : 4)
    if (candidate.expect.held_out_use !== undefined)
      expect(result.confirmation.held_out_use).toBe(candidate.expect.held_out_use)
    expect(ResultSchema.safeParse(result).success).toBe(true)
    expect(LoopViewSchema.safeParse(view).success).toBe(true)
  })
})

describe("required conditions of the RSI gate", () => {
  const rejectingConditions = contract.$defs.conditions.required.filter(
    (condition) => condition !== "evidence_grade",
  )

  it.each(rejectingConditions)("rejects a call that fails the %s condition", (condition) => {
    const failing = rejectedScenarios.filter(
      (candidate) => evaluate(candidate).conditions[condition] === "fail",
    )

    expect(failing.map((candidate) => candidate.condition)).toContain(condition)
  })

  it("has a scenario for each rejection code and each review reason", () => {
    const covered = new Set(SCENARIOS.flatMap((candidate) => candidate.expect.reason_codes))

    expect(
      [...REJECTION_REASONS, ...REVIEW_REASONS].filter((reason) => !covered.has(reason)),
    ).toEqual([])
  })

  it("marks low control strength and rejects a call without an evidence grade", () => {
    for (const name of ["evidence-external-submission", "evidence-direct-cli-execution"]) {
      const result = evaluate(scenario(name))
      expect(result.evidence.control_strength).toBe("low")
      expect(result.reason_codes).toContain("evidence_control_strength_low")
    }
    expect(evaluate(scenario("improvement-observed")).evidence.control_strength).toBe("controlled")
    const missing = evaluate(scenario("evidence-grade-missing"))
    expect(missing.verdict).toBe("rejected")
    expect(missing.evidence).toEqual({
      evidence_grade: null,
      control_strength: "unknown",
      grader_isolation: null,
      private_data_access: "unknown",
    })
  })

  it("sends prompt-only grader isolation to a person only for a better result", () => {
    const promptOnly = SCENARIOS.filter((candidate) =>
      candidate.name.endsWith("-with-prompt-only-grader-isolation"),
    )
    expect(promptOnly).toHaveLength(CONCLUSION_TABLE.length)

    for (const candidate of promptOnly) {
      const result = evaluate(candidate)
      const row = candidate.conclusion
      // The verdict of each row is the same with prompt-only grader isolation.
      expect(result.verdict).toBe(row.verdict)
      expect(result.evidence.grader_isolation).toBe("prompt_only")
      if (row.verdict === "rejected") {
        expect(row.comparison_result !== "better" || row.independent_check !== "passed").toBe(true)
        expect(result.reason_codes).toEqual(row.reason_codes)
      } else {
        expect(row.comparison_result).toBe("better")
        expect(result.reason_codes).toContain("grader_isolation_prompt_only")
      }
    }
  })

  it("shows the reviewer when the model could reach the private data, and does not reject for it", () => {
    for (const [name, value] of [
      ["private-data-access-possible", "possible"],
      ["private-data-access-unknown", "unknown"],
      // A record without the value is read as unknown.
      ["private-data-access-not-recorded", "unknown"],
    ]) {
      const result = evaluate(scenario(name))
      expect(result.verdict).toBe("human_review_required")
      expect(result.evidence.private_data_access).toBe(value)
      expect(result.reason_codes).toContain("private_data_access_not_blocked")
      expect(loopView(result).reason_codes).toEqual(["improvement_observed_unconfirmed"])
    }
    const blocked = evaluate(scenario("improvement-observed"))
    expect(blocked.evidence.private_data_access).toBe("blocked")
    expect(blocked.reason_codes).not.toContain("private_data_access_not_blocked")

    const rejected = evaluate(scenario("private-data-access-does-not-change-a-rejection"))
    expect(rejected.verdict).toBe("rejected")
    expect(rejected.evidence.private_data_access).toBe("possible")
    expect(rejected.reason_codes).toEqual(["comparison_unchanged"])
  })

  it("rejects a quick check result at any depth of the call", () => {
    const call = baseCall()
    call.evidence.comparison.history = [{ nested: [{ approval_evidence: false }] }]
    const result = evaluateRsiGate({
      registrationText: JSON.stringify(baseRegistration()),
      callText: JSON.stringify(call),
    })

    expect(result.verdict).toBe("rejected")
    expect(result.reason_codes).toContain("quick_check_not_evidence")
    expect(result.conditions.sealed_gate_evidence).toBe("fail")
  })

  it("uses a held-out case for confirmation only if it was never public or is newer than the model", () => {
    const use = (name) => evaluate(scenario(name)).confirmation
    expect(use("improvement-observed")).toEqual({
      status: "not_available",
      held_out_use: "confirmation_eligible",
    })
    expect(use("held-out-public-after-training-cutoff").held_out_use).toBe("confirmation_eligible")
    expect(use("held-out-public-before-training-cutoff").held_out_use).toBe("exploration_only")
    expect(use("held-out-training-cutoff-not-stated").held_out_use).toBe("exploration_only")
  })
})

describe("the RSI gate has no approval path", () => {
  it("has two verdicts and no exit code 0", () => {
    expect(contract.properties.verdict.enum).toEqual(["rejected", "human_review_required"])
    expect(contract.properties.exit_code.enum).toEqual([3, 4])
    expect(contract.properties.human_review).toEqual({ const: "required" })
    expect(contract.properties.merge_authorized).toEqual({ const: false })
    for (const candidate of SCENARIOS) {
      const result = evaluate(candidate)
      expect([3, 4]).toContain(result.exit_code)
      expect(result.human_review).toBe("required")
      expect(result.merge_authorized).toBe(false)
    }
  })

  it("sends a call to a person only from a better Goppi result that the independent check passed", () => {
    for (const candidate of SCENARIOS.filter((item) => item.callText === undefined)) {
      const { comparison, independent_check: check } = JSON.parse(
        scenarioInputs(candidate).callText,
      ).evidence
      const better =
        comparison.classification === "improvement_observed" &&
        comparison.quality_exit_code === 4 &&
        comparison.comparison_result === "better" &&
        comparison.hard_failures.length === 0
      const passed = check.status === "passed"
      if (!better || !passed) expect(evaluate(candidate).verdict).toBe("rejected")
      if (candidate.expect.verdict === "human_review_required") expect(better && passed).toBe(true)
    }
  })

  it.each([
    ["verdict", "approved"],
    ["exit_code", 0],
    ["human_review", "not_required"],
    ["merge_authorized", true],
    ["reason_codes", []],
    ["reason_codes", ["improvement_observed_unconfirmed", "comparison_worse"]],
  ])("refuses a result with %s %j", (field, value) => {
    const result = { ...evaluate(scenario("improvement-observed")), [field]: value }

    expect(conforms(contract, result)).toBe(false)
    expect(ResultSchema.safeParse(result).success).toBe(false)
  })

  const gate = join(EXAMPLE_DIRECTORY, "rsi-gate.mjs")
  const start = (script, ...args) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8" })
  const REJECTED_INPUT = {
    schema: "goppi.rsi_gate_loop_view.v1",
    verdict: "rejected",
    reason_codes: ["gate_input_invalid"],
  }
  /** The two input files of a call that goes to a person, in a new directory. */
  const inputFiles = () => {
    const place = mkdtempSync(join(directory, "call-"))
    const { registrationText, callText } = scenarioInputs(scenario("improvement-observed"))
    writeFileSync(join(place, "registration.json"), registrationText)
    writeFileSync(join(place, "call.json"), callText)
    return {
      place,
      registration: ["--registration", join(place, "registration.json")],
      call: ["--call", join(place, "call.json")],
      result: ["--result", join(place, "result.json")],
    }
  }
  /** The files that the three commands need, so that a test can change them. */
  const copiedExample = () => {
    const root = mkdtempSync(join(directory, "copy-"))
    cpSync(EXAMPLE_DIRECTORY, join(root, "examples/rsi-gate"), { recursive: true })
    for (const url of [CONTRACT_SCHEMA_URL, CONTRACT_DOCUMENT_URL]) {
      const path = fileURLToPath(url).slice(fileURLToPath(new URL("../..", import.meta.url)).length)
      mkdirSync(join(root, path, ".."), { recursive: true })
      cpSync(url, join(root, path))
    }
    return root
  }

  it("needs the registration, the call and the result file, each one time", () => {
    const { place, registration, call, result } = inputFiles()
    const path = result[1]
    for (const args of [
      [],
      [...registration, ...call],
      [...registration, ...call, `--result=${path}`],
      [...registration, ...call, "--result"],
      [...registration, ...call, ...result, ...result],
      [...registration, ...call, ...result, "--verbose", "1"],
    ]) {
      const run = start(gate, ...args)
      expect(run.status).toBe(3)
      expect(JSON.parse(run.stdout)).toEqual(REJECTED_INPUT)
    }
    expect(existsSync(path)).toBe(false)
    expect(start(gate, ...registration, ...call, ...result).status).toBe(4)
    expect(readdirSync(place).sort()).toEqual(["call.json", "registration.json", "result.json"])
  })

  it("refuses a result path that is an input, and keeps the input", () => {
    const { place, registration, call } = inputFiles()
    symlinkSync(place, `${place}-link`)
    for (const path of [call[1], registration[1], join(`${place}-link`, "call.json")]) {
      const before = readFileSync(path, "utf8")
      const run = start(gate, ...registration, ...call, "--result", path)
      expect(run.status).toBe(3)
      expect(JSON.parse(run.stdout)).toEqual(REJECTED_INPUT)
      expect(readFileSync(path, "utf8")).toBe(before)
    }
  })

  it("refuses a result path that an input names through a symbolic link, and keeps the file", () => {
    const { place, registration, call } = inputFiles()
    for (const [name, path] of [
      ["registration", registration[1]],
      ["call", call[1]],
    ]) {
      const link = join(place, `${name}-link.json`)
      symlinkSync(path, link)
      const before = readFileSync(path, "utf8")
      const inputs =
        name === "call" ? [...registration, "--call", link] : ["--registration", link, ...call]
      const run = start(gate, ...inputs, "--result", path)
      expect(JSON.parse(run.stdout)).toEqual(REJECTED_INPUT)
      expect(readFileSync(path, "utf8")).toBe(before)
    }
  })

  it.each(["registration", "call"])(
    "refuses a result path that is another name of the %s file, and keeps the two inputs",
    (name) => {
      const { place, registration, call } = inputFiles()
      const path = { registration, call }[name][1]
      const names = [join(place, `${name}-hard-link.json`)]
      linkSync(path, names[0])
      // Only some file systems read a path with other letter case as the same file.
      const upper = join(place, `${name}.JSON`)
      if (existsSync(upper)) names.push(upper)
      const read = () => [registration[1], call[1]].map((file) => readFileSync(file))
      const before = read()
      for (const other of names) {
        const run = start(gate, ...registration, ...call, "--result", other)
        expect(run.status).toBe(3)
        expect(JSON.parse(run.stdout)).toEqual(REJECTED_INPUT)
        expect(read()).toEqual(before)
        expect(readFileSync(other)).toEqual(readFileSync(path))
      }
    },
  )

  it.each(["registration", "call"])(
    "refuses a result path that is the path of a missing %s file, and writes no file",
    (name) => {
      const { place, registration, call } = inputFiles()
      const missing = join(place, "missing.json")
      const inputs =
        name === "call"
          ? [...registration, "--call", missing]
          : ["--registration", missing, ...call]
      const run = start(gate, ...inputs, "--result", missing)
      expect(run.status).toBe(3)
      expect(JSON.parse(run.stdout)).toEqual(REJECTED_INPUT)
      expect(existsSync(missing)).toBe(false)
    },
  )

  it("rejects without an answer when it cannot write the result", () => {
    const { registration, call } = inputFiles()
    const absent = join(directory, "absent-directory", "result.json")
    const run = start(gate, ...registration, ...call, "--result", absent)
    expect(run.status).toBe(3)
    expect(run.stdout).toBe("")
    expect(run.stderr).toContain("internal error")
  })

  it("leaves no result of an earlier call", () => {
    const { place, registration, result } = inputFiles()
    writeFileSync(result[1], "an earlier result")
    const run = start(gate, ...registration, "--call", join(place, "absent.json"), ...result)
    expect(run.status).toBe(3)
    expect(JSON.parse(readFileSync(result[1], "utf8")).reason_codes).toEqual(["gate_input_invalid"])
  })

  it("rejects when its contract schema is missing or is not JSON", () => {
    const { registration, call, result } = inputFiles()
    const root = copiedExample()
    const schema = join(root, "resources/rsi-gate/rsi_gate_result.v1.schema.json")
    const copy = join(root, "examples/rsi-gate/rsi-gate.mjs")
    expect(start(copy, ...registration, ...call, ...result).status).toBe(4)
    writeFileSync(schema, "{")
    expect(start(copy, ...registration, ...call, ...result)).toMatchObject({
      status: 3,
      stdout: "",
    })
    rmSync(schema)
    expect(start(copy, ...registration, ...call, ...result)).toMatchObject({
      status: 3,
      stdout: "",
    })
  })

  it("does its work when a symbolic link starts it", () => {
    const { registration, call, result } = inputFiles()
    const root = copiedExample()
    symlinkSync(join(root, "examples/rsi-gate"), join(root, "linked"))
    const linkTo = (name) => {
      const link = join(root, `link-${name}`)
      symlinkSync(join(root, "examples/rsi-gate", name), link)
      return [link, join(root, "linked", name)]
    }

    for (const path of linkTo("rsi-gate.mjs")) {
      const review = start(path, ...registration, ...call, ...result)
      expect(review.status).toBe(4)
      expect(JSON.parse(review.stdout).verdict).toBe("human_review_required")
      expect(start(path)).toMatchObject({ status: 3 })
    }
    const document = join(root, "docs/RSI_GATE_CONTRACT.md")
    for (const path of linkTo("write-contract-tables.mjs")) {
      writeFileSync(document, contractDocument.replace("| `rejected` | 3 |", "| `rejected` | 0 |"))
      expect(start(path).status).toBe(0)
      expect(readFileSync(document, "utf8")).toBe(contractDocument)
    }
    writeFileSync(document, "no marker")
    expect(start(linkTo("contract-tables.mjs")[0]).status).toBe(0)
    expect(start(join(root, "linked/write-contract-tables.mjs")).status).not.toBe(0)

    // One scenario is sufficient to show that the runner runs. A wrong answer must not end with 0.
    const scenarios = join(root, "examples/rsi-gate/synthetic-scenarios.mjs")
    const text = readFileSync(scenarios, "utf8")
    writeFileSync(
      scenarios,
      text.replace("export const SCENARIOS = [", "const ALL_SCENARIOS = [") +
        "\nexport const SCENARIOS = ALL_SCENARIOS.slice(0, 1)\n",
    )
    for (const path of linkTo("run-synthetic-example.mjs")) {
      const run = start(path)
      expect(run.stdout).toContain("1 of 1 synthetic scenarios gave the expected result.")
      expect(run.status).toBe(0)
    }
    writeFileSync(scenarios, readFileSync(scenarios, "utf8").replace("slice(0, 1)", "slice(0, 0)"))
    expect(start(join(root, "link-run-synthetic-example.mjs")).status).toBe(1)
  })
})

describe("what the loop receives from the RSI gate", () => {
  it("receives a verdict and codes, and no number", () => {
    for (const candidate of SCENARIOS) {
      const view = loopView(evaluate(candidate))
      expect(Object.keys(view)).toEqual(["schema", "verdict", "reason_codes"])
      expect(view.reason_codes.every((reason) => typeof reason === "string")).toBe(true)
    }
  })

  it("receives no sealed rejection code", () => {
    const visible = new Set([...SETUP_REJECTION_REASONS, SEALED_EVIDENCE_REJECTED])
    for (const candidate of rejectedScenarios) {
      const view = loopView(evaluate(candidate))
      expect(view.reason_codes.filter((reason) => !visible.has(reason))).toEqual([])
      expect(
        view.reason_codes.filter((reason) => SEALED_REJECTION_REASONS.includes(reason)),
      ).toEqual([])
    }
  })

  it("receives the same bytes for each call that only sealed rules reject", () => {
    const sealedOnly = rejectedScenarios.filter((candidate) =>
      candidate.expect.reason_codes.every((reason) => SEALED_REJECTION_REASONS.includes(reason)),
    )
    // Each sealed rule has a scenario here, so no sealed rule can change the answer to the loop.
    expect(new Set(sealedOnly.flatMap((candidate) => candidate.expect.reason_codes))).toEqual(
      new Set(SEALED_REJECTION_REASONS),
    )
    const views = new Set(
      sealedOnly.map((candidate) => JSON.stringify(judgeScenario(candidate).loopView)),
    )
    expect(views.size).toBe(1)
    // The first test starts one process for each scenario. Two processes show the bytes here.
    const answers = [sealedOnly[0], sealedOnly.at(-1)].map((candidate) => {
      const { exitCode, stdout, stderr } = runScenario(candidate, directory)
      return JSON.stringify({ exitCode, stdout, stderr })
    })

    expect(new Set(answers)).toEqual(
      new Set([
        JSON.stringify({
          exitCode: 3,
          stdout:
            '{"schema":"goppi.rsi_gate_loop_view.v1","verdict":"rejected","reason_codes":["sealed_evidence_rejected"]}\n',
          stderr: "",
        }),
      ]),
    )
  })

  it("receives the same bytes for each call that goes to a person", () => {
    // The review reasons differ: prompt-only grader isolation, access to the private data, the
    // evidence grade and the budget basis.
    expect(new Set(reviewScenarios.flatMap((candidate) => candidate.expect.reason_codes))).toEqual(
      new Set(REVIEW_REASONS),
    )
    const views = new Set(
      reviewScenarios.map((candidate) => JSON.stringify(judgeScenario(candidate).loopView)),
    )
    expect(views.size).toBe(1)
    const answers = [reviewScenarios[0], reviewScenarios.at(-1)].map((candidate) => {
      const { exitCode, stdout, stderr } = runScenario(candidate, directory)
      return JSON.stringify({ exitCode, stdout, stderr })
    })

    expect(new Set(answers)).toEqual(
      new Set([
        JSON.stringify({
          exitCode: 4,
          stdout:
            '{"schema":"goppi.rsi_gate_loop_view.v1","verdict":"human_review_required","reason_codes":["improvement_observed_unconfirmed"]}\n',
          stderr: "",
        }),
      ]),
    )
  })

  it("does not get the output or the files of a sealed run, as the document says", () => {
    expect(contractText).toContain(
      "Do not give the loop the output of `goppi gate`, `goppi report`, `goppi run` or the MCP server of Goppi for a run of the sealed gate. They show totals or case results of the held-out stage. The files in the `.goppi` directory of such a run also show them: keep that directory where the loop cannot read it.",
    )
  })

  it("does not show that a sealed rule failed when a setup rule failed", () => {
    const result = evaluate(scenario("several-rules-fail"))

    expect(result.reason_codes).toEqual([
      "task_changed",
      "regression_observed",
      "cost_limit_exceeded",
    ])
    expect(loopView(result).reason_codes).toEqual(["task_changed"])
  })
})

describe("repeated calls of the RSI gate", () => {
  it("counts the maximum false pass probability, not the nominal alpha", () => {
    const first = evaluate(scenario("improvement-observed")).significance_budget
    expect(first).toEqual({
      loop_budget: 0.1,
      basis: "provisional",
      aa_evidence_digest: null,
      assumption: "independent_cases_with_equal_probabilities",
      method: "paired_binary_score_v1",
      minimum_meaningful_improvement: 0.05,
      arms_run_separately: true,
      nominal_alpha: 0.05,
      max_false_pass_probability: 0.0587,
      pairs: 12,
      independent_units: 12,
      call_index: 1,
      spent_before: 0,
      spent_after: 0.0587,
    })

    // Two calls at nominal alpha 0.05 are 0.10 by the nominal count, which is not larger than the
    // budget. The gate counts 0.0587 for each call and rejects the second call.
    const second = evaluate(scenario("second-call-exceeds-significance-budget"))
    expect(second.significance_budget.spent_after).toBe(0.1174)
    expect(second.reason_codes).toEqual(["significance_budget_exceeded"])
  })

  it("rejects a call that has no calculated value and gives no spent value after it", () => {
    const result = evaluate(
      scenario("design-without-a-false-pass-probability-another-number-of-pairs"),
    )

    expect(result.reason_codes).toEqual(["false_pass_probability_not_available"])
    expect(result.significance_budget.spent_after).toBeNull()
  })

  it("rejects fewer pairs than the minimum and accepts the minimum", () => {
    expect(MINIMUM_PAIRS).toBe(6)
    expect(evaluate(scenario("pairs-below-minimum")).significance_budget.pairs).toBe(5)
    expect(evaluate(scenario("pairs-below-minimum")).reason_codes).toContain("pairs_below_minimum")
    expect(evaluate(scenario("minimum-pairs")).verdict).toBe("human_review_required")
  })

  it("marks the default budget and the default design as provisional", () => {
    expect(DEFAULT_SIGNIFICANCE_BUDGET).toEqual({ loop_budget: 0.1, basis: "provisional" })
    expect(DEFAULT_COMPARISON_DESIGN).toEqual({
      method: "paired_binary_score_v1",
      pairs: 12,
      minimum_meaningful_improvement: 0.05,
      nominal_alpha: 0.05,
    })
    for (const name of ["default_significance_budget", "default_comparison_design"])
      expect(contract.$defs[name].description).toMatch(
        /provisional.*Replace it with the result of the A\/A measurement/su,
      )
    expect(baseRegistration().significance_budget).toEqual(DEFAULT_SIGNIFICANCE_BUDGET)
    expect(evaluate(scenario("improvement-observed")).reason_codes).toContain(
      "significance_budget_provisional",
    )
  })

  it("keeps the call budget apart from the significance level budget", () => {
    const exhausted = evaluate(scenario("call-budget-exhausted"))
    expect(exhausted.conditions).toMatchObject({ call_budget: "fail", significance_budget: "pass" })
    expect(exhausted.call_budget).toEqual({ call_index: 4, max_calls: 3 })

    const overspent = evaluate(scenario("second-call-exceeds-significance-budget"))
    expect(overspent.conditions).toMatchObject({ call_budget: "pass", significance_budget: "fail" })
  })
})

describe("input of the RSI gate", () => {
  const paths = (value, prefix = []) =>
    typeof value !== "object" || value === null || Array.isArray(value)
      ? []
      : Object.keys(value).flatMap((key) => [
          [...prefix, key],
          ...paths(value[key], [...prefix, key]),
        ])
  const without = (value, [key, ...rest]) => {
    const copy = { ...value }
    if (rest.length === 0) delete copy[key]
    else copy[key] = without(copy[key], rest)
    return copy
  }
  const inputs = { registration: baseRegistration(), call: baseCall() }
  const schemas = { registration: RegistrationSchema, call: CallSchema }
  /** A record without one of these values is read as the cautious value. It stays valid. */
  const OPTIONAL = [
    "evidence.private_data_access",
    "evidence.comparison_design.arms_run_separately",
  ]

  it("reads the base registration and the base call", () => {
    for (const name of ["registration", "call"]) {
      expect(conforms(contract.$defs[name], inputs[name])).toBe(true)
      expect(schemas[name].safeParse(inputs[name]).success).toBe(true)
    }
  })

  it("reads a call without an optional value as the cautious value", () => {
    for (const path of OPTIONAL) {
      const changed = without(inputs.call, path.split("."))
      expect(conforms(contract.$defs.call, changed)).toBe(true)
      expect(CallSchema.safeParse(changed).success).toBe(true)
      expect(EvidenceSchema.safeParse(changed.evidence).success).toBe(true)
    }
    expect(
      evaluate(scenario("private-data-access-not-recorded")).evidence.private_data_access,
    ).toBe("unknown")
    const unrecorded = evaluate(scenario("arm-separation-not-recorded"))
    expect(unrecorded.significance_budget.arms_run_separately).toBe(false)
    expect(unrecorded.reason_codes).toEqual(["arm_separation_not_declared"])
  })

  it.each(
    ["registration", "call"].flatMap((name) =>
      paths(inputs[name])
        .map((path) => [name, path.join(".")])
        .filter(([, path]) => name !== "call" || !OPTIONAL.includes(path)),
    ),
  )("rejects a %s without %s", (name, path) => {
    const changed = without(inputs[name], path.split("."))
    const result = evaluateRsiGate({
      registrationText: JSON.stringify(name === "registration" ? changed : inputs.registration),
      callText: JSON.stringify(name === "call" ? changed : inputs.call),
    })

    expect(result.verdict).toBe("rejected")
    // A fault of the evidence is a sealed rejection, so the loop does not see it.
    if (path.startsWith("evidence.")) {
      expect(result.reason_codes).toEqual(["sealed_evidence_invalid"])
      expect(loopView(result).reason_codes).toEqual([SEALED_EVIDENCE_REJECTED])
      expect(EvidenceSchema.safeParse(changed.evidence).success).toBe(false)
    } else {
      expect(result.reason_codes).toContain("gate_input_invalid")
      expect(schemas[name].safeParse(changed).success).toBe(false)
    }
  })

  it("shows a condition that it did not read as not assessed", () => {
    const evidenceInvalid = evaluate(scenario("evidence-grade-missing"))
    const inputInvalid = evaluate(scenario("check-design-not-registered"))
    expect(evidenceInvalid.reason_codes).toEqual(["sealed_evidence_invalid"])
    expect(inputInvalid.reason_codes).toEqual(["gate_input_invalid"])
    for (const { condition, rejection_codes: codes } of CONDITION_RULES) {
      const quickCheck = condition === "sealed_gate_evidence"
      const setup =
        codes.length > 0 && codes.every((code) => SETUP_REJECTION_REASONS.includes(code))
      expect([condition, evidenceInvalid.conditions[condition]]).toEqual([
        condition,
        quickCheck || setup ? "pass" : "not_assessed",
      ])
      expect([condition, inputInvalid.conditions[condition]]).toEqual([
        condition,
        quickCheck ? "pass" : "not_assessed",
      ])
    }
  })

  it("reads the same cases in another order as the same sealed set", () => {
    const registration = baseRegistration()
    registration.held_out.cases.reverse()
    expect(registration.held_out.cases).not.toEqual(baseRegistration().held_out.cases)
    expect(judge(() => {}, registration).verdict).toBe("human_review_required")
  })

  it.each(["registration", "call"])(
    "rejects a %s with a field that is not in the contract",
    (name) => {
      const changed = { ...inputs[name], approved: true }
      const result = evaluateRsiGate({
        registrationText: JSON.stringify(name === "registration" ? changed : inputs.registration),
        callText: JSON.stringify(name === "call" ? changed : inputs.call),
      })

      expect(result.reason_codes).toEqual(["gate_input_invalid"])
      expect(schemas[name].safeParse(changed).success).toBe(false)
    },
  )
})

describe("evidence that is not an object or has a very long list", () => {
  it.each([[null], [[]], [""], [0]])("rejects the evidence %j with the sealed code", (evidence) => {
    const result = judge((call) => {
      call.evidence = evidence
    })
    expect(result.reason_codes).toEqual(["sealed_evidence_invalid"])
    expect(loopView(result).reason_codes).toEqual([SEALED_EVIDENCE_REJECTED])
  })

  it("does not compare the items of a list that is too long", () => {
    const reasons = Array.from({ length: 5000 }, (_, index) => `reason-${index}`)
    let read = 0
    const counted = new Proxy(reasons, {
      get: (target, key) => {
        if (typeof key === "string" && /^\d+$/u.test(key)) read += 1
        return Reflect.get(target, key)
      },
    })
    expect(conforms({ uniqueItems: true, maxItems: 8 }, counted)).toBe(false)
    expect(read).toBe(0)
  })

  it("names the candidate change in the result", () => {
    const { change_digest } = baseCall().candidate
    expect(evaluate(scenario("improvement-observed")).candidate_change_digest).toBe(change_digest)
    expect(evaluate(scenario("cost-limit-exceeded")).candidate_change_digest).toBe(change_digest)
    expect(evaluate(scenario("very-deep-setup-part")).candidate_change_digest).toBeNull()
    const other = evaluate(scenario("evidence-of-another-change"))
    expect(other.candidate_change_digest).toBe(change_digest)
  })
})

describe("input of the RSI gate with very deep nesting", () => {
  const nested = (levels) => `${"[".repeat(levels)}${"]".repeat(levels)}`
  const start = (callText, registrationText) => {
    const place = mkdtempSync(join(directory, "deep-"))
    const paths = ["registration", "call", "result"].map((name) => join(place, `${name}.json`))
    writeFileSync(paths[0], registrationText)
    writeFileSync(paths[1], callText)
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        join(EXAMPLE_DIRECTORY, "rsi-gate.mjs"),
        ...["--registration", paths[0], "--call", paths[1], "--result", paths[2]],
      ],
      { encoding: "utf8" },
    )
    return { status, stdout, stderr }
  }
  const { registrationText } = scenarioInputs(scenario("improvement-observed"))
  const callWith = (key, value) => {
    const call = baseCall()
    const [first, ...rest] = key.split(".").toReversed()
    let target = call
    for (const name of rest.toReversed()) target = target[name]
    target[first] = "PLACE"
    return JSON.stringify(call).replace('"PLACE"', value)
  }
  const sealed = {
    status: 3,
    stdout:
      '{"schema":"goppi.rsi_gate_loop_view.v1","verdict":"rejected","reason_codes":["sealed_evidence_rejected"]}\n',
    stderr: "",
  }

  it.each([
    "evidence.comparison",
    "evidence.comparison.hard_failures",
    "evidence.independent_check.checked",
    "evidence.private_data_access",
    "evidence.not_in_the_contract",
  ])("answers as each other sealed rejection when %s is deep", (key) => {
    expect(start(callWith(key, nested(5000)), registrationText)).toEqual(sealed)
  })

  it("compares two deep values of one list without an internal error", () => {
    const list = `[${nested(5000)},${nested(5000)}]`
    expect(start(callWith("evidence.comparison.hard_failures", list), registrationText)).toEqual(
      sealed,
    )
    expect(start(callWith("evidence.regression", nested(200000)), registrationText)).toEqual(sealed)
  })

  it("finds a quick check result below 5,000 levels", () => {
    const deep = nested(5000).replace("[]", '[{"approval_evidence":false}]')
    const { status, stdout, stderr } = start(
      callWith("evidence.regression", deep),
      registrationText,
    )
    expect([status, stderr]).toEqual([3, ""])
    expect(JSON.parse(stdout).reason_codes).toEqual(["quick_check_not_evidence"])
  })

  it("rejects a deep value outside the evidence as input that is not valid", () => {
    const registration = JSON.stringify({ ...baseRegistration(), extra: "PLACE" })
    // Two deep cases. The gate reads the format of a case before it looks for a repeated one.
    const repeated = baseRegistration()
    repeated.held_out.cases = ["PLACE", "PLACE"]
    for (const answer of [
      start(
        JSON.stringify(baseCall()),
        JSON.stringify(repeated).replaceAll('"PLACE"', nested(5000)),
      ),
      start(callWith("binding.extra", nested(5000)), registrationText),
      start(JSON.stringify(baseCall()), registration.replace('"PLACE"', nested(5000))),
    ]) {
      expect([answer.status, answer.stderr]).toEqual([3, ""])
      expect(JSON.parse(answer.stdout).reason_codes).toEqual(["gate_input_invalid"])
    }
  })
})

describe("conclusion of the RSI gate from the two results", () => {
  const rowOf = (comparison, check) =>
    CONCLUSION_TABLE.filter(
      (row) => row.comparison_result === comparison && row.independent_check === check,
    )

  it("has one row for each pair of a Goppi result and an independent check result", () => {
    for (const comparison of constants("comparison_result"))
      for (const check of constants("independent_check_status"))
        expect(rowOf(comparison, check)).toHaveLength(1)
    expect(CONCLUSION_TABLE).toHaveLength(16)
  })

  it("rejects each row but a better result that the independent check passed", () => {
    for (const row of CONCLUSION_TABLE)
      expect(row.verdict).toBe(
        row.comparison_result === "better" && row.independent_check === "passed"
          ? "human_review_required"
          : "rejected",
      )
  })

  it("gives the codes of each row from the vocabulary of its verdict", () => {
    for (const row of CONCLUSION_TABLE) {
      const vocabulary = row.verdict === "rejected" ? SEALED_REJECTION_REASONS : REVIEW_REASONS
      expect(row.reason_codes.length).toBeGreaterThan(0)
      expect(row.reason_codes.filter((reason) => !vocabulary.includes(reason))).toEqual([])
      if (row.verdict !== "rejected")
        expect(row.reason_codes).toContain("improvement_observed_unconfirmed")
    }
  })

  it.each(CONCLUSION_TABLE)(
    "follows the row $comparison_result and $independent_check: $verdict",
    (row) => {
      const candidate = SCENARIOS.find(
        (item) => item.conclusion === row && !item.name.includes("prompt-only"),
      )
      const result = evaluate(candidate)

      expect(result.verdict).toBe(row.verdict)
      expect(result.comparison_result).toBe(row.comparison_result)
      expect(result.independent_check.status).toBe(row.independent_check)
      // The row gives each code of a rejection. A call that goes to a person has the codes of
      // the row and the review facts.
      if (row.verdict === "rejected") expect(result.reason_codes).toEqual(row.reason_codes)
      else expect(result.reason_codes).toEqual(expect.arrayContaining(row.reason_codes))
    },
  )

  it("rejects a better result when worsening was not assessed, as a maintainer decision", () => {
    const result = evaluate(scenario("conclusion-better-and-worsening-not-assessed"))

    expect(result.verdict).toBe("rejected")
    expect(result.reason_codes).toEqual(["independent_check_worsening_not_assessed"])
    expect(result.independent_check).toMatchObject({
      status: "worsening_not_assessed",
      reasons: [],
    })
    expect(result.independent_check.not_checked).toContain("worsening")
    expect(contractText).toContain(
      "These rules are a maintainer decision (2026-12-22): 1. Goppi gives one comparison result: better, unchanged or worse.",
    )
    expect(contractText).toContain(
      "Only a better result that the independent check passed goes to a person. Each other pair is a rejection.",
    )
  })

  it("reads a regression warning as a rejection that the loop cannot tell from another one", () => {
    const warning = evaluate(scenario("regression-warning"))
    expect(warning.conditions.regression_check).toBe("fail")
    expect(loopView(warning)).toEqual(
      loopView(evaluate(scenario("comparison-unchanged-and-sealed-rejected"))),
    )
  })

  it("keeps the reason of the independent check for the reviewer and away from the loop", () => {
    for (const [name, status, reason] of [
      ["conclusion-better-and-rejected", "rejected", "worsening_confirmed"],
      ["independent-check-calculation-mismatch", "rejected", "calculation_mismatch"],
      ["independent-check-record-missing-or-changed", "rejected", "record_missing_or_changed"],
      ["independent-check-limit-exceeded", "rejected", "limit_exceeded"],
      ["independent-check-cost-time-limit-exceeded", "rejected", "cost_time_limit_exceeded"],
      ["conclusion-better-and-not-checked", "not_checked", "not_run"],
      ["independent-check-tool-not-installed", "not_checked", "checker_not_available"],
      ["independent-check-version-mismatch", "not_checked", "version_mismatch"],
      ["independent-check-input-refused", "not_checked", "input_refused"],
      ["independent-check-check-not-supported", "not_checked", "check_not_supported"],
      ["independent-check-arms-not-compared", "not_checked", "arms_not_compared"],
      ["independent-check-evidence-insufficient", "not_checked", "evidence_insufficient"],
      ["independent-check-no-criterion-registered", "not_checked", "no_criterion_registered"],
    ]) {
      const result = evaluate(scenario(name))
      expect(result.verdict).toBe("rejected")
      expect(result.independent_check).toMatchObject({ status, reasons: [reason] })
      expect(result.conditions.independent_check).toBe("fail")
      expect(JSON.stringify(loopView(result))).not.toContain(reason)
      expect(loopView(result).reason_codes).toEqual([SEALED_EVIDENCE_REJECTED])
    }
    expect(constants("independent_check_rejection")).toEqual([
      "calculation_mismatch",
      "record_missing_or_changed",
      "worsening_confirmed",
      "limit_exceeded",
      "cost_time_limit_exceeded",
    ])
    expect(constants("independent_check_not_checked")).toEqual([
      "not_run",
      "checker_not_available",
      "version_mismatch",
      "input_refused",
      "check_not_supported",
      "arms_not_compared",
      "evidence_insufficient",
      "no_criterion_registered",
    ])
  })

  it("keeps each reason when the independent check found two faults", () => {
    const result = evaluate(scenario("independent-check-worsening-and-limit"))
    expect(result.independent_check.reasons).toEqual(["worsening_confirmed", "limit_exceeded"])
    expect(result.reason_codes).toEqual(["independent_check_rejected"])
  })

  it("rejects each status with a reason of another status, and each status without its reason", () => {
    const vocabulary = {
      rejected: constants("independent_check_rejection"),
      not_checked: constants("independent_check_not_checked"),
    }
    const all = Object.values(vocabulary).flat()
    for (const status of constants("independent_check_status"))
      for (const reasons of [[], ...all.map((reason) => [reason])]) {
        const own = vocabulary[status]
        const valid = own === undefined ? reasons.length === 0 : own.includes(reasons[0])
        const result = judge((call) => {
          const check = JSON.parse(
            scenarioInputs(scenario(`conclusion-better-and-${status.replaceAll("_", "-")}`))
              .callText,
          ).evidence.independent_check
          call.evidence.independent_check = { ...check, reasons }
        })
        expect(result.reason_codes.includes("sealed_evidence_invalid")).toBe(!valid)
        expect(result.verdict).toBe(
          status === "passed" && valid ? "human_review_required" : "rejected",
        )
      }
  })

  it("shows a goal without a criterion as not checked, also when the independent check passed", () => {
    const result = evaluate(
      scenario("independent-check-passed-with-another-goal-without-criterion"),
    )
    expect(result.verdict).toBe("human_review_required")
    expect(result.independent_check.not_checked).toEqual([
      "record_integrity",
      "cost_time_limit",
      "improvement_rule",
      "violation_rate",
    ])
    // A goal with the name of an item would put one name in the two lists.
    for (const item of INDEPENDENT_CHECK_ITEMS) {
      const repeated = judge((call) => {
        call.evidence.independent_check.goals_without_criterion = [item]
      })
      expect(repeated.reason_codes).toEqual(["sealed_evidence_invalid"])
    }
  })

  it("rejects the independent check of another run, and shows the names to the reviewer only", () => {
    const passed = evaluate(scenario("improvement-observed"))
    expect(passed.comparison_run).toEqual({
      run_id: passed.independent_check.record.cycle_run_id,
      plan_digest: passed.independent_check.record.plan_digest,
    })
    for (const name of ["independent-check-of-another-run", "independent-check-of-another-plan"]) {
      const result = evaluate(scenario(name))
      expect(result.reason_codes).toEqual(["independent_check_record_mismatch"])
      expect(result.conditions.independent_check).toBe("fail")
      expect(result.comparison_run).toEqual(passed.comparison_run)
      expect(result.independent_check.record).not.toEqual(passed.independent_check.record)
      expect(loopView(result)).toEqual(loopView(evaluate(scenario("cost-limit-exceeded"))))
    }
    // The mismatch is also a rejection when the independent check itself rejected.
    const rejected = judge((call) => {
      const check = call.evidence.independent_check
      Object.assign(check, { status: "rejected", reasons: ["limit_exceeded"] })
      check.record.plan_digest = `sha256:${"0".repeat(64)}`
    })
    expect(rejected.reason_codes).toEqual([
      "independent_check_rejected",
      "independent_check_record_mismatch",
    ])
  })

  it("shows each item and 16 goal names of a check that checked nothing, and each item of a full one", () => {
    const goals = Array.from({ length: 16 }, (_, index) => `goal_${index}`)
    const empty = judge((call) => {
      const check = call.evidence.independent_check
      Object.assign(check, { status: "not_checked", reasons: ["evidence_insufficient"] })
      Object.assign(check, { checked: [], goals_without_criterion: goals })
    })
    expect(empty.reason_codes).toEqual(["independent_check_not_checked"])
    expect(empty.independent_check.not_checked).toEqual([...INDEPENDENT_CHECK_ITEMS, ...goals])
    expect(ResultSchema.safeParse(empty).success).toBe(true)

    const full = judge((call) => {
      call.evidence.independent_check.checked = [...INDEPENDENT_CHECK_ITEMS]
    })
    expect(full.verdict).toBe("human_review_required")
    expect(full.independent_check).toMatchObject({
      checked: INDEPENDENT_CHECK_ITEMS,
      not_checked: [],
    })
    expect(ResultSchema.safeParse(full).success).toBe(true)
  })

  it("rejects a check with another margin, stage or policy, and shows the two designs", () => {
    const registered = baseRegistration().independent_check_design
    const passed = evaluate(scenario("improvement-observed"))
    expect(passed.verdict).toBe("human_review_required")
    expect(passed.independent_check).toMatchObject({
      registered_design: registered,
      design: registered,
    })
    const others = {
      harm_margin: 0.9,
      stage: "same_batch",
      policy_digest: `sha256:${"0".repeat(64)}`,
    }
    for (const [key, value] of Object.entries(others)) {
      const result = judge((call) => {
        call.evidence.independent_check.design[key] = value
      })
      expect(result.reason_codes).toEqual(["independent_check_design_mismatch"])
      expect(result.conditions.independent_check).toBe("fail")
      expect(result.independent_check).toMatchObject({
        registered_design: registered,
        design: { ...registered, [key]: value },
      })
      expect(loopView(result)).toEqual(loopView(evaluate(scenario("cost-limit-exceeded"))))
    }
  })

  it("adds one code for three other values, and none for a refused check without values", () => {
    const { independent_check: other } = baseCall().evidence
    const design = {
      harm_margin: 0.9,
      stage: "held_out",
      policy_digest: `sha256:${"0".repeat(64)}`,
    }
    const none = { harm_margin: null, stage: null, policy_digest: null }
    const codes = (values) =>
      judge((call) => {
        call.evidence.independent_check = { ...other, ...values }
      }).reason_codes
    expect(codes({ design })).toEqual(["independent_check_design_mismatch"])
    expect(codes({ design: none })).toEqual(["sealed_evidence_invalid"])
    expect(codes({ design: none, status: "rejected", reasons: ["calculation_mismatch"] })).toEqual([
      "independent_check_rejected",
    ])
  })

  it("rejects a check with a smaller margin, and a margin that is almost equal", () => {
    const { harm_margin: margin } = baseRegistration().independent_check_design
    for (const used of [margin / 2, 0, margin - 1e-9, margin + 1e-9]) {
      const result = judge((call) => {
        call.evidence.independent_check.design.harm_margin = used
      })
      expect(result.reason_codes).toEqual(["independent_check_design_mismatch"])
    }
  })

  it("needs 4 better pairs of 12 for the pass rule of Goppi in the example", () => {
    const {
      pairs,
      nominal_alpha: alpha,
      minimum_meaningful_improvement: criterion,
    } = baseRegistration().comparison_design
    const passes = (better) =>
      tangoScoreInterval(
        { pass_pass: pairs - better, pass_fail: 0, fail_pass: better, fail_fail: 0 },
        2 * alpha,
      ).low > criterion
    expect([pairs, baseRegistration().independent_check_design.harm_margin]).toEqual([12, 0.1])
    expect([0, 1, 2, 3, 4, 5].map(passes)).toEqual([false, false, false, false, true, true])
    // The 7 pairs of Eosa come from real output of Eosa. No code of this repository counts them.
    expect(contractText).toContain(
      "In the example, with 12 pairs, the harm margin 0.1 and no worse pair, Goppi needs 4 better pairs and Eosa needs 7.",
    )
  })

  it("accepts each margin of the policy of Eosa and each stage, and the used value must be equal", () => {
    const answer = (values, used = values) => {
      const registration = baseRegistration()
      Object.assign(registration.independent_check_design, values)
      const valid = RegistrationSchema.safeParse(registration).success
      const result = judge((call) => {
        Object.assign(call.evidence.independent_check.design, used)
      }, registration)
      return [valid, result.verdict]
    }
    for (const values of [
      { harm_margin: 0 },
      { harm_margin: 0.9999 },
      { stage: "same_batch" },
      { stage: "held_in" },
      { stage: "held_out" },
    ])
      expect(answer(values)).toEqual([true, "human_review_required"])
    for (const values of [
      { harm_margin: 1 },
      { harm_margin: -0.01 },
      { harm_margin: "0.1" },
      { harm_margin: null },
      { stage: "confirm" },
      { stage: null },
      { policy_digest: "0".repeat(64) },
      { policy_digest: null },
    ])
      expect(answer(values, {})).toEqual([false, "rejected"])
    expect(contractText).toContain("The gate does not judge the size of the margin.")
  })

  it("lists what the independent check did and did not check, so that passed keeps one meaning", () => {
    const result = evaluate(scenario("improvement-observed"))

    expect(result.independent_check).toEqual({
      status: "passed",
      reasons: [],
      checked: ["paired_statistics", "worsening"],
      not_checked: ["record_integrity", "cost_time_limit", "improvement_rule"],
      registered_design: baseRegistration().independent_check_design,
      design: baseCall().evidence.independent_check.design,
      record: {
        cycle_run_id: expect.stringMatching(/^sha256:/u),
        plan_digest: expect.stringMatching(/^sha256:/u),
        content_digest: expect.stringMatching(/^sha256:/u),
      },
      checker_version: "0.0.0",
    })
    // No version calculates the better result of Goppi again. The contract must not read as if
    // one did.
    for (const candidate of SCENARIOS.filter((item) => item.callText === undefined)) {
      const check = evaluate(candidate).independent_check
      if (check === null) continue
      expect(check.not_checked).toContain("improvement_rule")
      const items = [...check.checked, ...check.not_checked]
      expect(items.filter((item) => INDEPENDENT_CHECK_ITEMS.includes(item)).sort()).toEqual(
        [...INDEPENDENT_CHECK_ITEMS].sort(),
      )
    }
    expect(contract.$defs.independent_check_item.oneOf.at(-1)).toMatchObject({
      const: "improvement_rule",
      description: expect.stringMatching(/No version does this yet/u),
    })
  })

  it("rejects a better comparison whose run has a hard failure or another failed condition", () => {
    const hardFailure = evaluate(scenario("hard-failure-with-a-better-comparison"))
    expect(hardFailure.comparison_result).toBe("better")
    expect(hardFailure.conditions).toMatchObject({ hard_failures: "fail", improvement: "fail" })
    expect(hardFailure.reason_codes).toEqual([
      "hard_failure",
      "classification_not_improvement_observed",
    ])

    const otherCondition = evaluate(scenario("comparison-better-without-improvement-observed"))
    expect(otherCondition.conditions).toMatchObject({ hard_failures: "pass", improvement: "fail" })
  })

  it("adds each review fact to a call that goes to a person and to no rejection", () => {
    expect(REVIEW_FACTS.map((fact) => fact.review_reason).sort()).toEqual(
      REVIEW_REASONS.filter((reason) => reason !== "improvement_observed_unconfirmed").sort(),
    )
    for (const candidate of rejectedScenarios)
      expect(
        evaluate(candidate).reason_codes.filter((reason) => REVIEW_REASONS.includes(reason)),
      ).toEqual([])
  })
})

describe("false pass probability of one RSI gate call", () => {
  /** Each count of wins and losses that passes the rule. One calculation for each design. */
  const passingCounts = (pairs, alpha, criterion) => {
    const passing = []
    for (let wins = 0; wins <= pairs; wins += 1)
      for (let losses = 0; wins + losses <= pairs; losses += 1) {
        const counts = {
          pass_pass: pairs - wins - losses,
          pass_fail: losses,
          fail_pass: wins,
          fail_fail: 0,
        }
        if (tangoScoreInterval(counts, 2 * alpha).low > criterion) passing.push([wins, losses])
      }
    return passing
  }
  const choose = (n, k) => {
    let value = 1
    for (let index = 1; index <= k; index += 1) value = (value * (n - k + index)) / index
    return value
  }
  /**
   * The pass probability of a design when `cases` cases can change, each with the given win and
   * loss probabilities. Each other case passes in the two arms.
   */
  const passProbability = (passing, cases) => {
    const weights = passing
      .filter(([wins, losses]) => wins + losses <= cases)
      .map(([wins, losses]) => [wins, losses, choose(cases, wins) * choose(cases - wins, losses)])
    return (win, loss) =>
      weights.reduce(
        (total, [wins, losses, weight]) =>
          total +
          weight * win ** wins * loss ** losses * (1 - win - loss) ** (cases - wins - losses),
        0,
      )
  }
  /** The largest pass probability over a grid, for a true difference equal to the criterion. */
  const largest = (steps, probabilityAt) => {
    let best = 0
    for (let step = 0; step <= steps; step += 1) best = Math.max(best, probabilityAt(step / steps))
    return best
  }
  const criterion = DEFAULT_COMPARISON_DESIGN.minimum_meaningful_improvement

  /** Each case has the same probabilities: a discordance rate from the criterion to 1. */
  const equalCases = (pairs, alpha) => {
    const probability = passProbability(passingCounts(pairs, alpha, criterion), pairs)
    return largest(4_000, (share) => {
      const discordance = criterion + (1 - criterion) * share
      return probability((discordance + criterion) / 2, (discordance - criterion) / 2)
    })
  }

  it.each(FALSE_PASS_TABLE)(
    "gives the table value for $pairs pairs at nominal alpha $nominal_alpha",
    ({ pairs, nominal_alpha: alpha, calculated, max_false_pass_probability: value }) => {
      expect(equalCases(pairs, alpha)).toBeCloseTo(calculated, 6)
      // The gate takes the calculated value, rounded up.
      expect(value).toBe(Math.ceil(calculated * 1e4) / 1e4)
    },
  )

  it("has the values of the function that Goppi uses for its own report", () => {
    expect(FALSE_PASS_TABLE.length).toBeGreaterThan(0)
    for (const row of FALSE_PASS_TABLE) {
      const goppi = worstCasePassProbability({
        pairs: row.pairs,
        alpha: row.nominal_alpha,
        threshold: row.minimum_meaningful_improvement,
      })
      expect(row.calculated).toBeCloseTo(goppi, 7)
      expect(row.max_false_pass_probability).toBe(Math.ceil(goppi * 1e4) / 1e4)
    }
  })

  it("can be larger than the table value when the cases do not have equal probabilities", () => {
    // 23 cases, and only 8 of them can change. The two arms run separately. The true difference
    // of the full set is the criterion.
    const difference = (criterion * 23) / 8
    const probability = passProbability(passingCounts(23, 0.05, criterion), 8)
    const fixedCases = largest(2_000, (share) => {
      const baseline = (1 - difference) * share
      return probability(
        (baseline + difference) * (1 - baseline),
        baseline * (1 - baseline - difference),
      )
    })

    expect(equalCases(23, 0.05)).toBeCloseTo(0.0712, 4)
    expect(fixedCases).toBeCloseTo(0.0811, 4)
    expect(contractText).toContain(
      `23 cases, and only 8 of them can change. The real value is ${percent(fixedCases)}, not ${percent(equalCases(23, 0.05))}.`,
    )
  })

  it("can be much larger when the two arms are tied", () => {
    // 12 cases, and 4 of them change. One grader selects one of the two answers, so a case that
    // changes always has a winner. The true difference of the full set is the criterion.
    const win = (1 + (criterion * 12) / 4) / 2
    const tied = passProbability(passingCounts(12, 0.05, criterion), 4)(win, 1 - win)

    expect(tied).toBeCloseTo(0.1093, 4)
    expect(tied).toBeGreaterThan(
      FALSE_PASS_TABLE.find((row) => row.pairs === 12).max_false_pass_probability,
    )
    expect(contractText).toContain(
      `With 12 cases, of which 4 change, the real value is ${percent(tied)}, not ${percent(equalCases(12, 0.05))}.`,
    )
  })

  it("states the assumption next to the value and rejects arms that did not run separately", () => {
    expect(FALSE_PASS_ASSUMPTION).toBe("independent_cases_with_equal_probabilities")
    expect(contract.$defs.false_pass_assumption.description).toMatch(
      /maximum only with this assumption/u,
    )
    expect(evaluate(scenario("improvement-observed")).significance_budget).toMatchObject({
      assumption: FALSE_PASS_ASSUMPTION,
      arms_run_separately: true,
    })
    const tied = evaluate(scenario("arms-not-run-separately"))
    expect(tied.reason_codes).toEqual(["arm_separation_not_declared"])
    expect(tied.conditions.significance_budget).toBe("fail")
  })
})

describe("the rule list has one place", () => {
  it("shows each table of the contract document as the schema gives it", () => {
    for (const name of Object.keys(CONTRACT_TABLES))
      expect(contractDocument).toContain(`<!-- goppi:rsi-gate:${name}:start -->`)
    expect(replaceContractTables(contractDocument)).toBe(contractDocument)
  })

  it("refuses a document with a table that is missing, repeated or not known", () => {
    const [start, end] = ["start", "end"].map((edge) => `<!-- goppi:rsi-gate:verdicts:${edge} -->`)

    expect(() => replaceContractTables(contractDocument.replace(start, ""))).toThrow(
      "RSI_GATE_TABLE_MARKERS_INVALID",
    )
    expect(() => replaceContractTables(`${contractDocument}\n${start}\n${end}\n`)).toThrow(
      "RSI_GATE_TABLE_MARKERS_INVALID",
    )
    expect(() =>
      replaceContractTables(`${contractDocument}\n<!-- goppi:rsi-gate:other:start -->\n`),
    ).toThrow("RSI_GATE_TABLE_UNKNOWN")
  })

  it("gives each rejection code but the two codes for invalid input to one condition", () => {
    expect(CONDITION_RULES.map((entry) => entry.condition)).toEqual(
      contract.$defs.conditions.required,
    )
    expect(CONDITION_RULES.flatMap((entry) => entry.rejection_codes).toSorted()).toEqual(
      REJECTION_REASONS.filter(
        (reason) => !["gate_input_invalid", "sealed_evidence_invalid"].includes(reason),
      ).toSorted(),
    )
  })

  it.each(SCENARIOS)(
    "fails a condition of $name only for a code of that condition",
    (candidate) => {
      const result = evaluate(candidate)

      for (const { condition, rejection_codes: codes } of CONDITION_RULES) {
        const failed = codes.some((code) => result.reason_codes.includes(code))
        const value = result.conditions[condition]
        if (value !== "not_assessed") expect(value).toBe(failed ? "fail" : "pass")
        else
          expect(
            ["gate_input_invalid", "sealed_evidence_invalid"].some((code) =>
              result.reason_codes.includes(code),
            ),
          ).toBe(true)
      }
    },
  )

  it("gives each rejection code one group, setup or sealed", () => {
    expect(new Set(REJECTION_REASONS).size).toBe(REJECTION_REASONS.length)
    expect(
      SETUP_REJECTION_REASONS.filter((reason) => SEALED_REJECTION_REASONS.includes(reason)),
    ).toEqual([])
  })

  it("uses the exit codes of goppi gate for the Goppi classifications", () => {
    const table = Object.fromEntries(
      contract.$defs.comparison.oneOf.map(({ properties }) => [
        properties.classification.const,
        properties.quality_exit_code.const,
      ]),
    )

    expect(table).toEqual(LOCAL_RUN_QUALITY_EXIT_CODES)
  })

  it("uses the comparison results of Goppi", () => {
    expect(constants("comparison_result")).toEqual(LocalRunComparisonResultSchema.options)
  })

  it("uses the reasons of Goppi, each with its comparison result", () => {
    expect(
      Object.fromEntries(
        COMPARISON_REASONS.map((entry) => [
          entry.comparison_result_reason,
          entry.comparison_result,
        ]),
      ),
    ).toEqual(
      Object.fromEntries(
        Object.entries(LOCAL_RUN_COMPARISON_RESULT_REASONS).map(([reason, { result }]) => [
          reason,
          result,
        ]),
      ),
    )
    expect(COMPARISON_REASONS).toHaveLength(Object.keys(LOCAL_RUN_COMPARISON_RESULT_REASONS).length)
  })

  it("sends one combination of reason and classification to a person and rejects each other one", () => {
    const reasons = [...Object.keys(LOCAL_RUN_COMPARISON_RESULT_REASONS), "a_later_reason"]
    const accepted = []
    for (const reason of reasons)
      for (const comparison of constants("comparison_result"))
        for (const [classification, exitCode] of Object.entries(LOCAL_RUN_QUALITY_EXIT_CODES)) {
          const result = judge((call) => {
            Object.assign(call.evidence.comparison, {
              classification,
              quality_exit_code: exitCode,
              comparison_result: comparison,
              comparison_result_reason: reason,
            })
          })
          if (result.verdict !== "rejected") accepted.push([reason, comparison, classification])
          const listed = COMPARISON_REASONS.some(
            (entry) =>
              entry.comparison_result_reason === reason &&
              entry.comparison_result === comparison &&
              entry.classifications.includes(classification),
          )
          expect(result.reason_codes.includes("comparison_not_usable")).toBe(!listed)
          expect(result.comparison_result_reason).toBe(listed ? reason : null)
        }
    expect(accepted).toEqual([["improvement_rule_met", "better", "improvement_observed"]])
  })
})

describe("the table from the output of Eosa to the independent check slot", () => {
  const rows = contract.$defs.eosa_output_table.const
  const vocabulary = {
    passed: [],
    worsening_not_assessed: [],
    rejected: constants("independent_check_rejection"),
    not_checked: constants("independent_check_not_checked"),
  }

  it("uses only statuses and reasons of the schema, each reason with its own status", () => {
    expect(rows).toHaveLength(14)
    expect(Object.keys(vocabulary).toSorted()).toEqual(
      constants("independent_check_status").toSorted(),
    )
    for (const { status, reasons } of rows) {
      expect(reasons).toHaveLength(vocabulary[status].length === 0 ? 0 : 1)
      for (const reason of reasons) expect(vocabulary[status]).toContain(reason)
    }
    // The gate runner writes the other three reasons without an output of Eosa.
    const written = ["not_run", "checker_not_available", "version_mismatch"]
    expect(new Set([...rows.flatMap(({ reasons }) => reasons), ...written])).toEqual(
      new Set(Object.values(vocabulary).flat()),
    )
    expect(rows.flatMap(({ reasons }) => reasons)).not.toEqual(expect.arrayContaining(written))
  })

  it.each(rows)("gives $status $reasons a verdict: $eosa_output", ({ status, reasons }) => {
    const base = JSON.parse(
      scenarioInputs(scenario(`conclusion-better-and-${status.replaceAll("_", "-")}`)).callText,
    ).evidence.independent_check
    const result = judge((call) => {
      call.evidence.independent_check = { ...base, reasons }
    })

    expect(result.independent_check).toMatchObject({ status, reasons })
    expect(result.verdict).toBe(status === "passed" ? "human_review_required" : "rejected")
    if (status !== "passed") expect(result.reason_codes).toEqual([`independent_check_${status}`])
  })

  it("passes one output only, and reads the refusals before each other output", () => {
    const passed = rows.filter(({ status }) => status === "passed")
    expect(passed.map((row) => row.eosa_output)).toEqual([
      "`evidence_state` is `criteria_met`, and `compare_versions` is `no_harm_found`",
    ])
    // Each `reject` is read before the evidence state, so an unknown code cannot become a pass.
    const place = (part) => rows.findIndex((row) => row.eosa_output.includes(part))
    expect(place("`reject` with each other code")).toBeLessThan(place("`criteria_met`"))
    expect(rows.slice(0, 4).every((row) => row.eosa_output.startsWith("Exit code 2 "))).toBe(true)
    expect(rows[2]).toEqual({
      eosa_output: "Exit code 2 with the reason `INVALID_ARGUMENTS_SEE_HELP`",
      status: "not_checked",
      reasons: ["check_not_supported"],
    })
    expect(rows[3].reasons).toEqual(["input_refused"])
    expect(rows[4].reasons).toEqual(["check_not_supported"])
    expect(contractText).toContain("**`needs_human_review` is not a pass.**")
    expect(contractText).toContain("Read the rows from the top and use the first row that agrees")
    expect(contractText).toContain("Read the top-level `goals`.")
    expect(contractText).toContain("It rejects in four cases")
  })
})

/**
 * The document tells a gate runner how to use the two checks of Eosa together. No code of the
 * example does this. The functions here follow the text of the document, and they take each status
 * and reason from the table of the schema. The expected answers are written by hand.
 */
describe("the check of the harm margin together with the cost and time check", () => {
  /**
   * Real output of `eosa statistics-ledger --json` for synthetic cases and runs, with only the
   * values that the table reads. `no evidence state` is the ledger itself: a gate runner that
   * forgets the second command has this output.
   */
  const real = JSON.parse(
    readFileSync(new URL("eosa-statistics-ledger-output.json", import.meta.url), "utf8"),
  )
  /** Written by hand: this Eosa gives no such code. */
  const rejectWith = (finding, ...codes) => ({
    exit_code: 0,
    output: {
      conclusion: "reject",
      reasons: codes,
      evidence_state: "criteria_not_met",
      goals: [{ goal: "compare_versions", finding, codes }],
    },
  })
  const HARM = real.harm_margin_check
  const COST = {
    ...real.cost_and_time_check,
    // Written by hand: a check that stopped before its end.
    "no row": { exit_code: 137 },
    "reject with an unknown code": rejectWith("a_later_finding", "A_LATER_CODE"),
    "reject with a known and an unknown code": rejectWith(
      "limit_exceeded",
      "COST_TIME_ABOVE_LIMIT",
      "A_LATER_CODE",
    ),
  }

  const rows = contract.$defs.eosa_output_table.const
  const find = (start, ...parts) =>
    rows.find(
      ({ eosa_output: text }) =>
        text.startsWith(start) && parts.some((part) => text.includes(part)),
    )
  /** The status and the reasons that the table gives for one output, or `undefined`. */
  const tableAnswer = ({ exit_code: exitCode, output, error }) => {
    if (exitCode === 2)
      return (
        find("Exit code 2 ", `\`${error.reason}\``) ?? find("Exit code 2 ", "each other reason")
      )
    if (exitCode !== 0) return undefined
    if (output.evidence_state === undefined) return find("The output has no `evidence_state`", "")
    if (output.conclusion === "reject") {
      const known = output.reasons.flatMap(
        (code) => find("Conclusion `reject` with the code ", `\`${code}\``) ?? [],
      )
      if (known.length === 0) return find("Conclusion `reject` with each other code", "")
      return { status: "rejected", reasons: known.flatMap(({ reasons }) => reasons) }
    }
    const { finding, codes } = output.goals.find(({ goal }) => goal === "compare_versions") ?? {
      codes: [],
    }
    const state = `\`evidence_state\` is \`${output.evidence_state}\``
    return (
      find(
        state,
        `\`compare_versions\` is \`${finding}\``,
        ...codes.map((code) => `\`${code}\``),
      ) ??
      find(state, "`compare_versions` is not ", "for each other cause") ??
      find(state, "")
    )
  }
  const readCheck = (run) => {
    const { status, reasons } = tableAnswer(run) ?? {
      status: "not_checked",
      reasons: ["check_not_supported"],
    }
    return { status, reasons }
  }
  /** The items that the check of the harm margin really checked. A refused input gives none. */
  const checkedItems = (run) => {
    const finding = run.output?.goals[0].finding
    if (finding === undefined) return []
    return finding === "undetermined" ? ["paired_statistics"] : ["paired_statistics", "worsening"]
  }
  /** The cost and time check adds its item only when it gave an answer about its limit. */
  const costItem = (run) =>
    ["limit_not_exceeded", "limit_exceeded"].includes(run.output?.goals?.[0].finding)
      ? ["cost_time_limit"]
      : []
  /** The four lines of the document, in their order, and then `checked`. */
  const combine = (harmRun, costRun) => {
    const harm = readCheck(harmRun)
    const cost = readCheck(costRun)
    const checked = [...checkedItems(harmRun), ...costItem(costRun)]
    const rejected = [harm, cost].filter(({ status }) => status === "rejected")
    if (rejected.length > 0) {
      const reasons = [...new Set(rejected.flatMap((check) => check.reasons))]
      return { status: "rejected", reasons, checked }
    }
    if (harm.status === "not_checked") return { ...harm, checked: [] }
    if (harm.status !== "passed") return { ...harm, checked }
    if (
      costRun.exit_code === 2 ||
      costRun.output?.conclusion === "reject" ||
      costRun.output?.evidence_state === undefined ||
      tableAnswer(costRun) === undefined
    )
      return { status: "not_checked", reasons: cost.reasons, checked: [] }
    return { ...harm, checked }
  }
  /** The gate reads the combined result. The other values come from the check of the harm margin. */
  const judgeCombined = (harmRun, costRun) =>
    judge((call) => {
      const check = call.evidence.independent_check
      Object.assign(check, combine(harmRun, costRun))
      if (harmRun.exit_code === 2)
        check.design = { harm_margin: null, stage: null, policy_digest: null }
    })

  const HARM_ORDER = [
    "passed",
    "worsening confirmed",
    "record changed",
    "worsening not assessed",
    "input refused",
  ]
  /** The status, then each reason. One column for each check of the harm margin, in that order. */
  // biome-ignore format: one line for each output of the cost and time check
  const EXPECTED = {
    LEDGER_ENTRY_DIGEST_MISMATCH: ["rejected record_missing_or_changed", "rejected worsening_confirmed record_missing_or_changed", "rejected record_missing_or_changed", "rejected record_missing_or_changed", "rejected record_missing_or_changed"],
    COST_COVERAGE_MISMATCH: ["rejected calculation_mismatch", "rejected worsening_confirmed calculation_mismatch", "rejected record_missing_or_changed calculation_mismatch", "rejected calculation_mismatch", "rejected calculation_mismatch"],
    INVALID_ARGUMENTS_SEE_HELP: ["not_checked check_not_supported", "rejected worsening_confirmed", "rejected record_missing_or_changed", "worsening_not_assessed", "not_checked input_refused"],
    SOURCE_READ_FAILED: ["not_checked input_refused", "rejected worsening_confirmed", "rejected record_missing_or_changed", "worsening_not_assessed", "not_checked input_refused"],
    "no evidence state": ["not_checked check_not_supported", "rejected worsening_confirmed", "rejected record_missing_or_changed", "worsening_not_assessed", "not_checked input_refused"],
    "no row": ["not_checked check_not_supported", "rejected worsening_confirmed", "rejected record_missing_or_changed", "worsening_not_assessed", "not_checked input_refused"],
    "limit exceeded": ["rejected cost_time_limit_exceeded", "rejected worsening_confirmed cost_time_limit_exceeded", "rejected record_missing_or_changed cost_time_limit_exceeded", "rejected cost_time_limit_exceeded", "rejected cost_time_limit_exceeded"],
    "reject with an unknown code": ["not_checked check_not_supported", "rejected worsening_confirmed", "rejected record_missing_or_changed", "worsening_not_assessed", "not_checked input_refused"],
    "reject with a known and an unknown code": ["rejected cost_time_limit_exceeded", "rejected worsening_confirmed cost_time_limit_exceeded", "rejected record_missing_or_changed cost_time_limit_exceeded", "rejected cost_time_limit_exceeded", "rejected cost_time_limit_exceeded"],
    "limit met": ["passed", "rejected worsening_confirmed", "rejected record_missing_or_changed", "worsening_not_assessed", "not_checked input_refused"],
    "interval crosses the limit": ["passed", "rejected worsening_confirmed", "rejected record_missing_or_changed", "worsening_not_assessed", "not_checked input_refused"],
    "no criterion": ["passed", "rejected worsening_confirmed", "rejected record_missing_or_changed", "worsening_not_assessed", "not_checked input_refused"],
  }
  const PAIRS = Object.entries(EXPECTED).flatMap(([cost, cells]) =>
    cells.map((expected, index) => ({ harm: HARM_ORDER[index], cost, expected })),
  )

  it("has each output of the two checks one time", () => {
    expect(Object.keys(HARM)).toEqual(HARM_ORDER)
    expect(Object.keys(COST).toSorted()).toEqual(Object.keys(EXPECTED).toSorted())
    expect(PAIRS).toHaveLength(60)
  })

  it.each(PAIRS)("$harm with $cost: $expected", ({ harm, cost, expected }) => {
    const [status, ...reasons] = expected.split(" ")
    const result = judgeCombined(HARM[harm], COST[cost])

    expect(result.reason_codes).not.toContain("sealed_evidence_invalid")
    expect(result.independent_check).toMatchObject({ status, reasons })
    // `cost_time_limit` is in one of the two lists: it was checked only when the limit was met or
    // exceeded, and a result with the status not_checked has no checked item.
    const answered = [
      "limit met",
      "limit exceeded",
      "reject with a known and an unknown code",
    ].includes(cost)
    const { checked, not_checked: notChecked } = result.independent_check
    expect(checked.includes("cost_time_limit")).toBe(answered && status !== "not_checked")
    expect(notChecked.includes("cost_time_limit")).toBe(!answered || status === "not_checked")
    if (status === "passed") {
      expect(result.verdict).toBe("human_review_required")
      return
    }
    expect(result.verdict).toBe("rejected")
    expect(result.reason_codes).toEqual([`independent_check_${status}`])
    if (status === "not_checked") expect(result.independent_check.checked).toEqual([])
  })

  it("does not take a goal without a criterion from the cost and time check", () => {
    // Eosa gives the goal of the two checks the same name. The name makes a pass not valid.
    const [goal] = COST["no criterion"].output.goals
    expect(goal).toMatchObject({ goal: "compare_versions", codes: ["NO_CRITERION_REGISTERED"] })
    const result = judge((call) => {
      call.evidence.independent_check.goals_without_criterion = [goal.goal]
    })
    expect(result.reason_codes).toEqual(["sealed_evidence_invalid"])
    expect(contractText).toContain(
      "Take also `record` and `goals_without_criterion` from that check",
    )
  })

  it("has the four lines in the document, in their order", () => {
    const lines = [
      "Then use the first line that applies:",
      "1. When the table gives `rejected` for at least one of the two checks, write `rejected`. Write only the reasons of the `rejected` rows, each reason one time.",
      "2. When the check of the harm margin has `not_checked` or `worsening_not_assessed`, keep that status and its reasons.",
      "3. When the cost and time check ends with exit code 2, gives `reject`, has no `evidence_state`, or gives an output that no row describes, do not keep `passed`. Write `not_checked` with the reason from the table, and leave `checked` empty.",
      "4. In each other case, keep `passed`. The row `arms_not_compared` is the usual row for a cost and time check that met its limit.",
      "Then write `checked`. Take the items from the check of the harm margin. Add `cost_time_limit` only when the cost and time check gave an answer: the finding is `limit_not_exceeded` or `limit_exceeded`.",
      "For `not_checked`, `checked` stays empty. When the result has `cost_time_limit` in `not_checked`, `passed` does not tell that the limit was met.",
    ]
    expect(contractText).toContain(lines.join(" "))
    expect(contractText).toContain(
      "This is also the rule for an exit code other than 0 and 2, and for a check that stopped or ran out of time.",
    )
  })
})

describe("the RSI gate contract document", () => {
  const defaults = { ...DEFAULT_COMPARISON_DESIGN, ...DEFAULT_SIGNIFICANCE_BUDGET }

  it("marks each default value as provisional, to replace with the A/A result", () => {
    const table = CONTRACT_TABLES.defaults().split("\n").slice(2)

    expect(table).toHaveLength(4)
    for (const row of table)
      expect(row).toContain("Provisional value. Replace it with the result of the A/A measurement.")
    expect(defaults).toEqual({
      method: "paired_binary_score_v1",
      pairs: 12,
      minimum_meaningful_improvement: 0.05,
      nominal_alpha: 0.05,
      loop_budget: 0.1,
      basis: "provisional",
    })
    expect(MINIMUM_PAIRS).toBe(6)
    expect(contractText).toContain(
      "The gate rejects a registered design that has fewer than 6 complete pairs.",
    )
  })

  it("shows how many calls the default budget allows for each nominal alpha", () => {
    const rows = FALSE_PASS_TABLE.filter((row) => row.pairs === defaults.pairs).map((row) => [
      row.nominal_alpha,
      `${(row.calculated * 100).toFixed(2)}%`,
      callsInBudget(row.max_false_pass_probability, defaults.loop_budget),
    ])

    expect(rows).toEqual([
      [0.05, "5.86%", 1],
      [0.025, "2.89%", 3],
      [0.01, "1.00%", 10],
    ])
    for (const row of rows) expect(contractDocument).toContain(`| ${row.join(" | ")} |`)
    // The gate gives the same number of calls as the table.
    for (const row of FALSE_PASS_TABLE.filter((item) => item.pairs === defaults.pairs)) {
      const allowed = callsInBudget(row.max_false_pass_probability, defaults.loop_budget)
      const registration = baseRegistration()
      registration.comparison_design.nominal_alpha = row.nominal_alpha
      registration.call_budget.max_calls = 20
      const at = (index) =>
        judge((call) => {
          call.evidence.comparison_design.nominal_alpha = row.nominal_alpha
          Object.assign(call.binding.sealed_call, { max_calls: 20, call_index: index })
        }, registration)
      expect(at(allowed).verdict).toBe("human_review_required")
      expect(at(allowed + 1).reason_codes).toEqual(["significance_budget_exceeded"])
    }
  })

  it("states the premises of the call budget and keeps it apart from the significance budget", () => {
    expect(contractText).toContain(
      "One call budget applies to one sealed set and one state directory.",
    )
    expect(contractText).toContain(
      "The improvement loop cannot read the key and cannot write to the state directory.",
    )
    expect(contractText).toContain("The call budget is not the significance level budget.")
    expect(contract.$defs.registration.properties.call_budget.description).toContain(
      "One call budget applies to one sealed set and one state directory.",
    )
  })

  it("states the assumption of the false pass probability and the rule that comes later", () => {
    expect(contractText).toContain(`The schema names it \`${FALSE_PASS_ASSUMPTION}\``)
    expect(contractText).toContain("The value is a maximum only with this assumption")
    expect(contractText).toContain(
      "A rule that holds when the cases have different probabilities comes in a later release.",
    )
    expect(contractText).toContain(
      "`improvement_observed` needs two stage conditions, so the count is conservative.",
    )
  })

  it("states the two limits of the independent check in this version", () => {
    expect(contractText).toContain(
      "The independent check does not calculate the better result of Goppi again.",
    )
    expect(contractText).toContain(
      "A later release adds these values in a new version of the exchange format. The formats v1 and v2 do not change.",
    )
    expect(contractText).toContain(
      "The preview format v3 has a nominal alpha for each test family of the analysis plan. It has no improvement criterion and no minimum number of pairs.",
    )
    expect(contractText).toContain(
      "The independent check does not yet prove that a record is complete and not changed.",
    )
  })

  it("states the held-out rule for confirmed and the recommendation for private data", () => {
    expect(contractText).toContain(
      "A `confirmed` result can use only two kinds of held-out cases. - The first kind is a case that was never public. - The second kind is a case that became public after the training cutoff of the evaluated model.",
    )
    expect(contractText).toContain(
      "Recommendation: collect the evidence for a loop gate with runs where the model cannot reach the hidden data, for example Docker runs.",
    )
    expect(contractText).toContain("This contract adds no command.")
  })

  it("names no number for a later release, and the quick check values as they are published", () => {
    for (const path of [
      "docs/RSI_GATE_CONTRACT.md",
      "docs/RSI_GATE_PLUGIN_HARNESS_TEAM.md",
      "examples/rsi-gate/README.md",
      "examples/rsi-gate/synthetic-scenarios.mjs",
      "resources/rsi-gate/rsi_gate_result.v1.schema.json",
    ])
      expect(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")).not.toMatch(
        /0\.1\.0|0\.0\.7/u,
      )
    for (const name of ["agent_roster_digest", "agent_count", "agent_slot"])
      expect(contractDocument).toContain(`\`${name}\``)
    expect(contractText).toContain(
      "the format of the quick check record are published in a later release.",
    )
    expect(contractText).toContain(
      "an agent that can select its own ID can also select its sample. So a quick check result is not used as approval evidence.",
    )
  })

  it("shows the two answers that a loop really receives", () => {
    const answers = [
      scenario("comparison-unchanged-and-sealed-rejected"),
      scenario("improvement-observed"),
    ].map((candidate) => JSON.stringify(loopView(evaluate(candidate))))

    for (const path of [CONTRACT_DOCUMENT_URL, new URL("README.md", `file://${EXAMPLE_DIRECTORY}`)])
      for (const answer of answers) expect(readFileSync(path, "utf8")).toContain(answer)
  })

  it.each([
    ["docs/RSI_GATE_CONTRACT.md"],
    ["docs/RSI_GATE_PLUGIN_HARNESS_TEAM.md"],
    ["examples/rsi-gate/README.md"],
  ])("has only links to files that exist in %s", (path) => {
    const url = new URL(`../../${path}`, import.meta.url)
    const links = [...readFileSync(url, "utf8").matchAll(/\]\((?!https?:|#)([^)#\s]+)/gu)]

    expect(links.length).toBeGreaterThan(0)
    for (const [, target] of links) expect(existsSync(new URL(target, url)), target).toBe(true)
  })

  it("is one page for the plug-in harness team use case", () => {
    const page = readFileSync(
      new URL("../../docs/RSI_GATE_PLUGIN_HARNESS_TEAM.md", import.meta.url),
      "utf8",
    )

    expect(page.split("\n").length).toBeLessThanOrEqual(80)
    for (const part of ["A/A false improvement rate", "`rejected`", "`human_review_required`"])
      expect(page).toContain(part)
  })
})

describe("real output of goppi gate as the input of the RSI gate", () => {
  /**
   * The files are the standard output of `goppi gate --run ALIAS --json` for synthetic local runs.
   * No run called a model. The other two values come from the sealed plan and the exported rows of
   * the same run.
   */
  const RUNS = [
    {
      // goppi try --scenario policy-better: measurement policy v2 with 12 pairs in each stage.
      name: "better",
      sealed: { minimumPairs: 12, heldInPairs: 12 },
      exitCode: 4,
      codes: undefined,
    },
    {
      // goppi try --scenario better: exit code 4 with measurement policy v1.
      name: "better-measurement-policy-v1",
      sealed: { minimumPairs: 12, heldInPairs: 12 },
      exitCode: 4,
      codes: ["comparison_design_not_recorded"],
    },
    {
      // Measurement policy v1 with a minimum of one pair. Held-in has 4 pairs.
      name: "better-few-pairs",
      sealed: { minimumPairs: 1, heldInPairs: 4 },
      exitCode: 4,
      codes: [
        "pairs_below_minimum",
        "comparison_design_not_recorded",
        "comparison_design_mismatch",
      ],
    },
    { name: "unchanged", exitCode: 2, codes: ["comparison_unchanged"] },
    { name: "unchanged-not-screened", exitCode: 2, codes: ["comparison_unchanged"] },
    { name: "worse", exitCode: 3, codes: ["comparison_worse"] },
    { name: "worse-held-in", exitCode: 2, codes: ["comparison_worse"] },
    // A paused run: goppi gate exits with 0.
    { name: "worse-paused", exitCode: 0, codes: ["comparison_worse"] },
    { name: "incomplete", exitCode: 2, codes: ["comparison_not_available"] },
  ]
  /** The names in the exchange record that Goppi exported from the run `better`. */
  const EXPORTED = {
    cycle_run_id: "sha256:6f5a18070515daa63db13dd7ecff052627f21bd977a72d813cff303fdcfb2e9f",
    plan_digest: "sha256:503dbff5cd8cdaebfb1f6f67a960b5a4cabb556e304b250e6b2ab5ef1a3cf0c8",
    content_digest: "sha256:7f5137e84b461c82d249d366362d24a07736a8753aec8ae51a0e65bb4fd6da9f",
  }
  const output = (name) =>
    JSON.parse(readFileSync(new URL(`goppi-gate-output/${name}.json`, import.meta.url), "utf8"))

  it("has one test for each file", () => {
    const files = readdirSync(new URL("goppi-gate-output/", import.meta.url))
    expect(files.toSorted()).toEqual(RUNS.map(({ name }) => `${name}.json`).toSorted())
  })

  it("takes the same evidence from an output that has the names of the response models", () => {
    const goppi = output("better")
    const arm = { answers_checked: 6, other_names_complete: true }
    const data = {
      ...goppi.data,
      response_model: {
        requested: "example-model-1",
        name_sets: "different",
        names_mixed: false,
        baseline: { ...arm, no_other_name_answers: 6, other_names: [] },
        candidate: {
          ...arm,
          no_other_name_answers: 0,
          other_names: [{ name: "served-model-a", answers: 6 }],
        },
      },
    }
    expect(HumanLocalRunViewSchema.safeParse(data).success).toBe(true)
    expect(evidenceFromGoppiOutput({ ...goppi, data }, {})).toEqual(
      evidenceFromGoppiOutput(goppi, {}),
    )
  })

  it.each(RUNS)("judges the run $name", ({ name, sealed, exitCode, codes }) => {
    const goppi = output(name)
    expect(HumanLocalRunViewSchema.safeParse(goppi.data).success).toBe(true)
    expect(goppi.data.quality_exit_code).toBe(exitCode)

    const evidence = evidenceFromGoppiOutput(goppi, {
      planDigest: EXPORTED.plan_digest,
      ...sealed,
      independentUnits: 12,
      armsRunSeparately: true,
    })
    // Without the values of the sealed plan, the base design shows the rule for the result alone.
    const result = judge((call) => {
      call.evidence.comparison = evidence.comparison
      call.evidence.independent_check.record = {
        ...EXPORTED,
        cycle_run_id: evidence.comparison.run_id,
      }
      if (sealed !== undefined) call.evidence.comparison_design = evidence.comparison_design
    })

    expect(result.verdict).toBe(codes === undefined ? "human_review_required" : "rejected")
    if (codes !== undefined) expect(result.reason_codes).toEqual(codes)
    expect(result.comparison_result).toBe(goppi.data.comparison_result)
    expect(result.comparison_result_reason).toBe(goppi.data.comparison_result_reason)
  })

  it("rejects the better run when the caller does not give the sealed values", () => {
    const { comparison, comparison_design } = evidenceFromGoppiOutput(output("better"), {
      planDigest: EXPORTED.plan_digest,
      independentUnits: 12,
      armsRunSeparately: true,
    })
    const result = judge((call) => {
      Object.assign(call.evidence, { comparison, comparison_design })
      call.evidence.independent_check.record = EXPORTED
    })
    expect(comparison.quality_exit_code).toBe(4)
    expect(result.reason_codes).toEqual(["comparison_design_not_recorded"])
  })

  it("keeps a missing minimum number of pairs and each hard failure of the run", () => {
    const values = {
      planDigest: EXPORTED.plan_digest,
      heldInPairs: 12,
      independentUnits: 12,
      armsRunSeparately: true,
    }
    const codes = (goppi, given) =>
      judge((call) => {
        Object.assign(call.evidence, evidenceFromGoppiOutput(goppi, given))
        call.evidence.independent_check.record = EXPORTED
      }).reason_codes
    expect(codes(output("better"), { ...values, minimumPairs: 12 })).not.toContain("hard_failure")
    // Only the minimum is missing. A default value here would send the call to a person.
    expect(codes(output("better"), values)).toEqual(["comparison_design_not_recorded"])
    // The stored runs have no hard failure, so this one is synthetic.
    const failed = output("better")
    failed.data.hard_failures = ["synthetic_failure"]
    expect(codes(failed, { ...values, minimumPairs: 12 })).toEqual(["hard_failure"])
  })

  it("rejects the check of the exported record when the comparison is of another run", () => {
    const codes = (name) =>
      judge((call) => {
        call.evidence.comparison = evidenceFromGoppiOutput(output(name), {
          planDigest: EXPORTED.plan_digest,
        }).comparison
        call.evidence.independent_check.record = EXPORTED
      }).reason_codes
    // The run view and the exported record of one run have the same run ID.
    expect(output("better").data.run_id).toBe(EXPORTED.cycle_run_id)
    expect(codes("better")).toEqual([
      "improvement_observed_unconfirmed",
      "significance_budget_provisional",
    ])
    expect(codes("better-measurement-policy-v1")).toEqual(["independent_check_record_mismatch"])
  })

  it("refuses the output of an earlier run view, which has no reason", () => {
    const earlier = output("better")
    earlier.data.schema = "goppi.local_run_view.v5"
    const incomplete = output("better")
    delete incomplete.data.hard_failures
    for (const value of [earlier, incomplete, {}, null])
      expect(() => evidenceFromGoppiOutput(value, {})).toThrow("RSI_GATE_GOPPI_OUTPUT_UNKNOWN")
  })
})

describe("confirmation evidence v2 as a design", () => {
  const read = (change = () => {}) => {
    const record = syntheticConfirmationEvidenceDesign()
    change(record)
    return readConfirmationEvidenceDesign(record)
  }

  it("reads the synthetic record and never gives confirmed", () => {
    expect(read()).toEqual({
      valid: true,
      status: "not_available",
      result: "improvement_observed_unconfirmed",
      human_approval: "required",
      open_items: [
        "cases_below_target",
        "held_out_rule_not_met",
        "target_provisional",
        "source_record_not_authenticated",
        "aa_evidence_not_sufficient",
        "contamination_not_cleared",
      ],
      supply: {
        cases: 6,
        by_source_kind: { private_synthetic: 2, private_repository: 2, public_commit: 2 },
        enrichment_minutes: 150,
        changed_lines: 95,
        estimated_minutes_for_target: 1000,
      },
      eligible_cases: 5,
      contamination_signal: "public_only_improvement",
    })
  })

  it("refuses a record that claims more, repeats a case or has one author and reviewer", () => {
    for (const change of [
      (record) => {
        record.status = "confirmed"
      },
      (record) => {
        record.sealed_cases.cases[1] = record.sealed_cases.cases[0]
      },
      (record) => {
        record.sealed_cases.cases[0].supply.reviewer_id = "author-1"
      },
    ])
      expect(read(change)).toEqual({ valid: false })
  })
})
