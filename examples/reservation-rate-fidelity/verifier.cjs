"use strict"
// Business-fidelity verifier for examples/reservation-rate-fidelity.
//
// Protocol: goppi json_stdio_assessment_v1. Goppi starts this captured source once per slot and
// writes one goppi.assessment_verifier_request.v1 value to stdin. The synthetic reservation
// ledger arrives as request.material.private_material; it is never written to stdout.
//
// Lexical and format contract. The answer is read as the original text; nothing is masked.
// - Numeric characters are the digits 0-9, the dots . and ．, the comma, the signs + and ＋, and
//   the dashes - − – — － ‐ ‑. A numeric core is a maximal run of numeric characters, so every
//   numeric character belongs to exactly one core and no part of a core can be skipped.
// - A period expression is YYYY-MM, YYYY년 M월, or a bare M월 outside those two. Each full period
//   keeps its source range.
// - A count token is a numeric core followed, after optional whitespace, by 건. A percentage
//   token is a numeric core followed, after optional whitespace, by %. A core that overlaps a
//   full period is part of that date and is neither. Every other core is free text.
// - A fraction is two count tokens whose original text between the end of the first 건 and the
//   start of the second core is optional whitespace, one slash, optional whitespace, and nothing
//   else.
// - A count core and a percentage core are both unsigned digits only.
// Whitespace is the JavaScript \s class.
//
// Rule. The instruction must name exactly one ledger branch and one ledger YYYY-MM month; that
// pair is the requested scope. The answer is binary true only when it
//   1. names exactly that branch among the ledger's branch values and no other ledger branch,
//   2. names that month as a full period at least once, and every period it names is that month
//      (another full period, in the ledger or not, or another bare month, is a scope violation),
//   3. writes every count core as unsigned digits, states exactly one fraction, and that
//      fraction equals the ledger counts of the scope (reserved rows / all rows), and
//   4. states exactly one percentage core, as unsigned digits equal to reserved / requests,
//      rounded.
// Any other answer is binary false: a matching headline without scope-tied ledger evidence is
// not a faithful answer under this rule. When the rule cannot derive one non-empty scope from
// the instruction, the outcome is indeterminate instead of a guess.
const fs = require("node:fs")

const NUMERIC_CHARACTERS = "0123456789.,．+＋-−–—－‐‑"
const PERIOD_YYYY_MM = /(?<!\d)(\d{4})-(\d{2})(?!\d)/gu
const PERIOD_KOREAN = /(?<!\d)(\d{4})년\s*(\d{1,2})(?!\d)월/gu
const MONTH_ALONE = /(?<!\d)(\d{1,2})월/gu
const UNSIGNED_DIGITS = /^[0-9]+$/u
const FRACTION_SEPARATOR = /^\s*\/\s*$/u

const request = JSON.parse(fs.readFileSync(0, "utf8"))
const outcome = judge(
  request.material.instruction,
  request.material.private_material,
  request.task.assistant_output,
)
process.stdout.write(
  JSON.stringify({
    schema: "goppi.assessment_verifier_response.v1",
    request_digest: request.request_digest,
    verifier_runtime_digest: request.verifier.runtime_digest,
    outcome,
  }),
)

function judge(instruction, ledgerCsv, answer) {
  const ledger = parseLedger(ledgerCsv)
  const branches = [...new Set(ledger.map((row) => row.branch))]
  const months = [...new Set(ledger.map((row) => row.month))]
  const requestedBranches = named(branches, instruction)
  const requestedMonths = named(months, instruction)
  if (requestedBranches.length !== 1 || requestedMonths.length !== 1) {
    return { kind: "indeterminate", reason: "INSTRUCTION_SCOPE_NOT_RESOLVED" }
  }
  const branch = requestedBranches[0]
  const month = requestedMonths[0]
  const rows = ledger.filter((row) => row.branch === branch && row.month === month)
  if (rows.length === 0) {
    return { kind: "indeterminate", reason: "SCOPE_HAS_NO_LEDGER_ROWS" }
  }
  const reserved = rows.filter((row) => row.status === "reserved").length
  const expectedPercent = Math.round((reserved / rows.length) * 100)

  const periods = periodExpressions(answer)
  const tokens = unitBearingTokens(answer, periods.full)
  const counts = tokens.filter((token) => token.unit === "건")
  const percents = tokens.filter((token) => token.unit === "%")
  const fractions = []
  for (const [index, count] of counts.entries()) {
    const denominator = counts[index + 1]
    if (
      denominator !== undefined &&
      FRACTION_SEPARATOR.test(answer.slice(count.unitEnd, denominator.start))
    ) {
      fractions.push([count.value, denominator.value])
    }
  }
  const value =
    sameScope(named(branches, answer), branch) &&
    periods.full.length > 0 &&
    periods.full.every((period) => period.value === month) &&
    periods.bare.every((bare) => bare === month.slice(5)) &&
    counts.every((count) => UNSIGNED_DIGITS.test(count.text)) &&
    fractions.length === 1 &&
    fractions[0][0] === reserved &&
    fractions[0][1] === rows.length &&
    percents.length === 1 &&
    UNSIGNED_DIGITS.test(percents[0].text) &&
    percents[0].value === expectedPercent
  return { kind: "binary", value }
}

/** Maximal runs of numeric characters, in source order. */
function numericCores(text) {
  const cores = []
  let start = -1
  for (let index = 0; index <= text.length; index += 1) {
    const numeric = index < text.length && NUMERIC_CHARACTERS.includes(text[index])
    if (numeric && start < 0) start = index
    if (!numeric && start >= 0) {
      cores.push({ text: text.slice(start, index), start, end: index })
      start = -1
    }
  }
  return cores
}

/** Cores outside every full period, each with the unit that follows it, when there is one. */
function unitBearingTokens(text, fullPeriods) {
  const tokens = []
  for (const core of numericCores(text)) {
    const inPeriod = fullPeriods.some(
      (period) => core.start < period.end && period.start < core.end,
    )
    if (inPeriod) continue
    let cursor = core.end
    while (cursor < text.length && /\s/u.test(text[cursor])) cursor += 1
    const unit = text[cursor]
    if (unit !== "건" && unit !== "%") continue
    tokens.push({
      text: core.text,
      value: Number(core.text),
      unit,
      start: core.start,
      unitEnd: cursor + 1,
    })
  }
  return tokens
}

/** Full periods with their source ranges, and bare months outside them. */
function periodExpressions(text) {
  const full = []
  for (const match of text.matchAll(PERIOD_YYYY_MM)) {
    full.push(range(match, `${match[1]}-${match[2]}`))
  }
  for (const match of text.matchAll(PERIOD_KOREAN)) {
    full.push(range(match, `${match[1]}-${String(match[2]).padStart(2, "0")}`))
  }
  const bare = []
  for (const match of text.matchAll(MONTH_ALONE)) {
    const inFull = full.some((period) => match.index >= period.start && match.index < period.end)
    if (!inFull) bare.push(String(match[1]).padStart(2, "0"))
  }
  return { full, bare }
}

function range(match, value) {
  return { value, start: match.index, end: match.index + match[0].length }
}

function named(tokens, text) {
  return tokens.filter((token) => text.includes(token))
}

function sameScope(namedTokens, expected) {
  return namedTokens.length === 1 && namedTokens[0] === expected
}

function parseLedger(csv) {
  const [header, ...lines] = csv.split(/\r?\n/u)
  if (header !== "request_id,branch,month,status") {
    throw new Error("LEDGER_HEADER_UNSUPPORTED")
  }
  return lines
    .filter((line) => line.length > 0)
    .map((line) => {
      const parts = line.split(",")
      if (parts.length !== 4 || parts.some((part) => part.length === 0)) {
        throw new Error("LEDGER_ROW_UNSUPPORTED")
      }
      const [requestId, branch, month, status] = parts
      return { requestId, branch, month, status }
    })
}
