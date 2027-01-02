// The tables of docs/RSI_GATE_CONTRACT.md that show the rule list of the contract schema.
//
// The schema is the one place for the rule list. The document shows it to a person. This file
// makes each table of the document from the schema, and a test fails when a committed table is
// not the made one. To change a rule, change the schema. Then run:
//
//   node examples/rsi-gate/write-contract-tables.mjs
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import {
  BASELINE_NEXT_STEPS,
  COMPARISON_REASONS,
  CONCLUSION_TABLE,
  CONDITION_RULES,
  CONTRACT_SCHEMA_URL,
  DEFAULT_COMPARISON_DESIGN,
  DEFAULT_SIGNIFICANCE_BUDGET,
  FALSE_PASS_TABLE,
  REVIEW_FACTS,
} from "./gate-rules.mjs"

export const CONTRACT_DOCUMENT_URL = new URL("../../docs/RSI_GATE_CONTRACT.md", import.meta.url)

const contract = JSON.parse(readFileSync(CONTRACT_SCHEMA_URL, "utf8"))
const definitions = contract.$defs
const code = (value) => `\`${value}\``
const codes = (values) => (values.length === 0 ? "None" : values.map(code).join(", "))
const cell = (value) => String(value).replaceAll("|", "\\|").replaceAll("\n", " ")
const table = (header, rows) =>
  [header, header.map(() => "---"), ...rows]
    .map((row) => `| ${row.map(cell).join(" | ")} |`)
    .join("\n")
/** A list of constants in the schema: one row for each value and its description. */
const described = (name, header) =>
  table(
    header,
    definitions[name].oneOf.map((entry) => [code(entry.const), entry.description]),
  )
const percent = (value) => `${(value * 100).toFixed(2)}%`

/**
 * The number of gate calls that a budget allows when each call takes the same value. The sum uses
 * the arithmetic of the gate.
 */
export function callsInBudget(value, budget) {
  let calls = 0
  while (Number(((calls + 1) * value).toFixed(12)) <= budget) calls += 1
  return calls
}

const provisional = definitions.budget_basis.oneOf.find(
  (entry) => entry.const === DEFAULT_SIGNIFICANCE_BUDGET.basis,
).description

/** Each table of the contract document, by the name in its markers. */
export const CONTRACT_TABLES = {
  verdicts: () =>
    table(
      ["Verdict", "Exit code", "Meaning"],
      contract.oneOf.map(({ properties, description }) => [
        code(properties.verdict.const),
        properties.exit_code.const,
        description,
      ]),
    ),
  "goppi-classifications": () =>
    table(
      ["Classification", "Exit code of `goppi gate`", "Meaning"],
      definitions.comparison.oneOf.map(({ properties, description }) => [
        code(properties.classification.const),
        properties.quality_exit_code.const,
        description,
      ]),
    ),
  "comparison-results": () => described("comparison_result", ["`comparison_result`", "Meaning"]),
  "comparison-reasons": () =>
    table(
      ["`comparison_result`", "`comparison_result_reason`", "Classifications that it can have"],
      COMPARISON_REASONS.map((entry) => [
        code(entry.comparison_result),
        code(entry.comparison_result_reason),
        codes(entry.classifications),
      ]),
    ),
  "independent-check-statuses": () =>
    described("independent_check_status", ["`status`", "Meaning"]),
  "independent-check-reasons": () =>
    table(
      ["`status`", "One value of `reasons`", "Meaning"],
      [
        ["rejected", "independent_check_rejection"],
        ["not_checked", "independent_check_not_checked"],
      ].flatMap(([status, name]) =>
        definitions[name].oneOf.map((entry) => [
          code(status),
          code(entry.const),
          entry.description,
        ]),
      ),
    ),
  "eosa-outputs": () =>
    table(
      ["Output of Eosa", "`status`", "`reasons`"],
      definitions.eosa_output_table.const.map((row) => [
        row.eosa_output,
        code(row.status),
        codes(row.reasons),
      ]),
    ),
  "independent-check-items": () => described("independent_check_item", ["Item", "Meaning"]),
  conclusion: () =>
    table(
      ["Comparison result of Goppi", "Independent check", "Verdict", "Reason codes"],
      CONCLUSION_TABLE.map((row) => [
        code(row.comparison_result),
        code(row.independent_check),
        code(row.verdict),
        codes(row.reason_codes),
      ]),
    ),
  conditions: () =>
    table(
      ["Condition", "Rule", "Rejection codes"],
      CONDITION_RULES.map((entry) => [
        code(entry.condition),
        entry.rule,
        codes(entry.rejection_codes),
      ]),
    ),
  "review-facts": () =>
    table(
      ["Evidence", "Values", "Review reason"],
      REVIEW_FACTS.map((fact) => [
        code(fact.evidence),
        codes(fact.values),
        code(fact.review_reason),
      ]),
    ),
  "setup-rejection-reasons": () => described("setup_rejection_reason", ["Code", "Rule"]),
  "baseline-next-steps": () =>
    table(
      ["Code", "Next step"],
      BASELINE_NEXT_STEPS.map((entry) => [code(entry.reason_code), entry.next_step]),
    ),
  "sealed-rejection-reasons": () => described("sealed_rejection_reason", ["Code", "Rule"]),
  "review-reasons": () => described("review_reason", ["Code", "Meaning"]),
  "evidence-grades": () => described("evidence_grade", ["`evidence_grade`", "Meaning"]),
  "grader-isolation": () => described("grader_isolation", ["`grader_isolation`", "Meaning"]),
  "private-data-access": () =>
    described("private_data_access", ["`private_data_access`", "Meaning"]),
  defaults: () =>
    table(
      ["Value", "Default", "Status"],
      [
        ["Complete pairs for each stage", DEFAULT_COMPARISON_DESIGN.pairs],
        [
          "Criterion (minimum meaningful improvement)",
          DEFAULT_COMPARISON_DESIGN.minimum_meaningful_improvement,
        ],
        ["Nominal alpha", DEFAULT_COMPARISON_DESIGN.nominal_alpha],
        ["Significance level budget of one loop", DEFAULT_SIGNIFICANCE_BUDGET.loop_budget],
      ].map((row) => [...row, provisional]),
    ),
  "budget-calls": () =>
    table(
      [
        "Complete pairs",
        "Nominal alpha",
        "False pass probability of one call",
        `Calls that a budget of ${DEFAULT_SIGNIFICANCE_BUDGET.loop_budget} allows`,
      ],
      FALSE_PASS_TABLE.map((row) => [
        row.pairs,
        row.nominal_alpha,
        percent(row.calculated),
        callsInBudget(row.max_false_pass_probability, DEFAULT_SIGNIFICANCE_BUDGET.loop_budget),
      ]),
    ),
  "false-pass-table": () =>
    table(
      ["Pass rule", "Criterion", "Nominal alpha", "Complete pairs", "Value that one call takes"],
      FALSE_PASS_TABLE.map((row) => [
        code(row.method),
        row.minimum_meaningful_improvement,
        row.nominal_alpha,
        row.pairs,
        row.max_false_pass_probability,
      ]),
    ),
}

const marker = (name, edge) => `<!-- goppi:rsi-gate:${name}:${edge} -->`
const ANY_MARKER = /<!-- goppi:rsi-gate:([a-z-]+):(?:start|end) -->/gu

/** Writes each table between its two markers. Each table must have its markers one time. */
export function replaceContractTables(document) {
  for (const [, name] of document.matchAll(ANY_MARKER))
    if (!Object.hasOwn(CONTRACT_TABLES, name)) throw new TypeError("RSI_GATE_TABLE_UNKNOWN")
  return Object.entries(CONTRACT_TABLES).reduce((text, [name, render]) => {
    const [start, end] = [marker(name, "start"), marker(name, "end")]
    const [from, to] = [text.indexOf(start), text.indexOf(end)]
    if (
      from < 0 ||
      to < from ||
      text.indexOf(start, from + 1) >= 0 ||
      text.indexOf(end, to + 1) >= 0
    )
      throw new TypeError("RSI_GATE_TABLE_MARKERS_INVALID")
    return `${text.slice(0, from + start.length)}\n${render()}\n${text.slice(to)}`
  }, document)
}

/** Writes the tables into the contract document. */
export function writeContractTables() {
  const path = fileURLToPath(CONTRACT_DOCUMENT_URL)
  writeFileSync(path, replaceContractTables(readFileSync(path, "utf8")))
}
