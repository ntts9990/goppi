import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { checkGrades, observations, plan } from "../../examples/doc-access-replay/scenario.mjs"

// Construct the two ledgers independently of Goppi. The opt-in test below uses both CLIs.
function sample() {
  const rows = observations()
  const input = {
    source: { run_id: plan.id },
    primary_case_ids: plan.cases.map((c) => c.case_id),
    planned_slots: rows.map(({ case_id, arm, repeat }) => ({ case_id, arm, repeat })),
    slot_records: rows.map(({ case_id, arm, repeat, answer }) => ({
      case_id,
      arm,
      repeat,
      outcome: Number(!(case_id.startsWith("allowed-") && answer === "409 stale")),
    })),
  }
  const report = {
    evidence_grade: "external_submission",
    grader_isolation: "prompt_only",
    human_review: "required",
    counts: { observed: 108, missing: 0, format_error: 0, grader_failure: 0 },
    rows: input.slot_records.map(({ repeat, outcome, ...slot }) => ({
      ...slot,
      repeat_index: repeat,
      value: outcome,
      status: "observed",
    })),
    pair_binary_input: input,
  }
  return { rows, input, report }
}

it("matches by slot even when rows arrive out of order", () => {
  const { rows, input, report } = sample()
  expect(checkGrades(rows.reverse(), report, input)).toEqual([
    { baseline: 25, candidate: 27 },
    { baseline: 25, candidate: 27 },
  ])
})

it.each([
  ["small sample", ({ rows }) => rows.splice(2)],
  ["missing repeat", ({ input }) => input.slot_records.pop()],
  [
    "no difference presented as an improvement",
    ({ rows, report, input }) => {
      for (const row of rows.filter((r) => r.arm === "baseline")) {
        row.answer = rows.find(
          (r) => r.arm === "candidate" && r.case_id === row.case_id && r.repeat === row.repeat,
        ).answer
      }
      for (const row of report.rows) row.value = 1
      for (const record of input.slot_records) record.outcome = 1
    },
  ],
  [
    "duplicate replacing another case",
    ({ report }) => {
      report.rows[1] = report.rows[0]
    },
  ],
  [
    "unknown case",
    ({ input }) => {
      input.planned_slots[0].case_id = "other"
    },
  ],
  [
    "wrong arm with unchanged totals",
    ({ input }) => {
      const pair = input.slot_records.filter((r) => r.case_id === "allowed-cache" && r.repeat === 1)
      for (const r of pair) r.outcome = 1 - r.outcome
    },
  ],
  [
    "claimed success",
    ({ report }) => {
      report.rows.find((r) => r.value === 0).value = 1
    },
  ],
  [
    "missing human review",
    ({ report }) => {
      report.human_review = "optional"
    },
  ],
])("rejects %s", (_, change) => {
  const data = sample()
  change(data)
  expect(() => checkGrades(data.rows, data.report, data.input)).toThrow()
})

it.each([
  ["candidate", "allowed-cache", "409 stale"],
  ["candidate", "allowed-summary", "403 denied"],
  ["candidate", "allowed-cache", "200 Sunday miss"],
  ["candidate", "revoked-mixed-cache", "403 denied rivers"],
  ["baseline", "revoked-source", "200 atlas: rivers and lakes"],
  ["baseline", "allowed-cache", "200 Sunday hit"],
])("rejects %s %s returning %s even with matching scores", (arm, id, answer) => {
  const { rows, report, input } = sample()
  const matches = (r) => r.arm === arm && r.case_id === id
  for (const row of rows.filter(matches)) row.answer = answer
  const value = Number(answer === "200 Sunday hit")
  for (const row of report.rows.filter(matches)) row.value = value
  for (const record of input.slot_records.filter(matches)) record.outcome = value
  expect(() => checkGrades(rows, report, input)).toThrow(id)
})

it.runIf(process.env.GOPPI_DOC_ACCESS_E2E === "1")(
  "runs the built Goppi CLI and local Eosa on the full fixture",
  () => {
    const output = execFileSync(process.execPath, ["examples/doc-access-replay/run.mjs"], {
      encoding: "utf8",
    })
    expect(output.match(/baseline 25\/27 → candidate 27\/27/g)).toHaveLength(2)
    expect(output).toContain("27 pairs, 2 improved, 25 both passed")
    expect(output).toContain("54 observations excluded")
    expect(output).toContain("not_measured / ASSUMPTIONS_DECLARED_FALSE")
    expect(output).toContain("Product acceptance on hold")
  },
  180_000,
)
