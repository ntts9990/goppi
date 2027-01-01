import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import {
  CostScoreRecordsError,
  parseCostScoreRecords,
} from "../../src/measurement/cost-score-records.js"
import { aaRun, costScoreRecords, eur, lasting, submittedRun, usd } from "./cost-score-fixture.js"

const read = (...runs: object[]) => parseCostScoreRecords(costScoreRecords(runs)).runs

function refusal(value: unknown) {
  try {
    parseCostScoreRecords(value)
  } catch (error) {
    if (!(error instanceof CostScoreRecordsError)) throw error
    return { paths: error.issues.map(({ path }) => path.join(".")), rule: error.rule }
  }
  throw new Error("the records were accepted")
}

describe("cost and score records", () => {
  it("reads the execution object of a submission without a change", () => {
    const { execution } = JSON.parse(
      readFileSync(
        new URL("../../examples/external-submission/repo-head.submission.json", import.meta.url),
        "utf8",
      ),
    )
    expect(read({ ...submittedRun(), execution })).toMatchObject([
      {
        cost: { currency: "USD", amount: 12.34 },
        elapsed_ms: 7_200_000,
        provenance: "operator_declared_unverified",
        agent_count: 4,
        agent_hours: 6.5,
      },
    ])
  })

  it("labels the cost and time of an A/A run and of its checkpoints as a runner's estimate", () => {
    const checkpoints = [{ elapsed_ms: 5, cost: usd(0.5), score: 0.1 }]
    expect(read(aaRun({ checkpoints }))).toMatchObject([
      {
        cost: usd(1),
        elapsed_ms: 60_000,
        provenance: "runner_reported_estimate",
        checkpoints: [{ ...checkpoints[0], provenance: "runner_reported_estimate" }],
      },
    ])
  })

  it.each([
    ["a submission without execution", submittedRun()],
    ["a graded row with a null execution", { ...submittedRun(), execution: null }],
    ["a submission that declares neither value", submittedRun({}, { agent_count: 2 })],
    [
      "a submission with a start and no finish",
      submittedRun({}, { started_at: "2026-12-01T00:00:00Z" }),
    ],
    ["an A/A run with an unknown cost and time", aaRun({ cost: "unknown", elapsed_ms: null })],
  ])("keeps the cost and time of %s as missing, not zero", (_name, run) => {
    expect(read(run)).toMatchObject([{ cost: null, elapsed_ms: null }])
  })

  it.each([
    ["a submission", submittedRun({}, { cost: usd(0), ...lasting(0) })],
    ["an A/A run", aaRun({ cost: usd(0), elapsed_ms: 0 })],
  ])("keeps a recorded zero of %s", (_name, run) => {
    expect(read(run)).toMatchObject([{ cost: usd(0), elapsed_ms: 0 }])
  })

  it("gives the runs in the order of case, repeat and arm", () => {
    const runs = [
      submittedRun({ case_id: "b" }),
      aaRun({ case_id: "a", repeat_index: 10 }),
      aaRun({ case_id: "a", repeat_index: 2 }),
      submittedRun({ case_id: "a", repeat_index: 2 }),
      aaRun({ case_id: "b" }),
    ]
    const order = [
      "a baseline 2",
      "a candidate 2",
      "a baseline 10",
      "b baseline 0",
      "b candidate 0",
    ]
    for (const input of [runs, runs.toReversed()])
      expect(read(...input).map((run) => `${run.case_id} ${run.arm} ${run.repeat_index}`)).toEqual(
        order,
      )
  })

  const point = { elapsed_ms: 10, cost: usd(0.1), score: 0.2 }
  const format = "A field is absent, unknown, or has a value that the record format does not allow."
  it.each<[string, object, string, string]>([
    ["an unknown field", aaRun({ note: "text" }), "note", format],
    ["a submission with an A/A cost", { ...submittedRun(), cost: usd(1) }, "cost", format],
    ["an A/A run without a cost", { ...aaRun(), cost: undefined }, "cost", format],
    ["a negative cost", aaRun({ cost: usd(-1) }), "cost.amount", format],
    ["a cost without a currency", aaRun({ cost: { amount: 1 } }), "cost", format],
    ["a time that is not a whole number", aaRun({ elapsed_ms: 0.5 }), "elapsed_ms", format],
    [
      "a declared value without its label",
      { ...submittedRun(), execution: { cost: usd(1) } },
      "execution.provenance",
      format,
    ],
    [
      "a declared value with a stronger label",
      submittedRun({}, { provenance: "verified", cost: usd(1) }),
      "execution.provenance",
      format,
    ],
    [
      "a finish before the start",
      submittedRun({}, { ...lasting(0), started_at: "2026-12-01T00:01:00Z" }),
      "execution",
      format,
    ],
    [
      "a declared time above the limit that Eosa has",
      submittedRun({}, { ...lasting(0), started_at: "1990-01-01T00:00:00Z" }),
      "execution.finished_at",
      "A run takes at most 1000000000000 milliseconds.",
    ],
    [
      "an accepted run that did not finish",
      aaRun({ completion: "censored" }),
      "acceptance",
      "A run that did not reach completion has the same state for acceptance as for completion.",
    ],
    [
      "checkpoints that go back in time",
      aaRun({ checkpoints: [point, point] }),
      "checkpoints.1.elapsed_ms",
      "Each checkpoint is later than the one before it.",
    ],
    [
      "a checkpoint after the end",
      aaRun({ checkpoints: [{ ...point, elapsed_ms: 60_001 }] }),
      "checkpoints",
      "No checkpoint is later than the end of its run.",
    ],
    [
      "another score at the end",
      aaRun({ checkpoints: [{ ...point, elapsed_ms: 60_000 }] }),
      "checkpoints",
      "A checkpoint at the end of a run has the score of that run.",
    ],
    [
      "a cost that becomes lower between checkpoints",
      aaRun({
        checkpoints: [
          point,
          { ...point, elapsed_ms: 20, cost: "unknown" },
          { ...point, elapsed_ms: 30, cost: usd(0) },
        ],
      }),
      "checkpoints.2.cost",
      "A cost includes all earlier cost of its run, so it never becomes lower.",
    ],
    [
      "a checkpoint that cost more than the run",
      aaRun({ checkpoints: [{ ...point, cost: usd(2) }] }),
      "checkpoints",
      "A cost includes all earlier cost of its run, so it never becomes lower.",
    ],
    [
      "two currencies in one run",
      aaRun({ checkpoints: [{ ...point, cost: eur(0.1) }] }),
      "checkpoints",
      "One run uses one currency.",
    ],
  ])("refuses %s and names the field", (_name, run, field, rule) => {
    // An absent field is not a property that holds undefined, as in a JSON file.
    const records = JSON.parse(JSON.stringify(costScoreRecords([aaRun({ case_id: "other" }), run])))
    expect(refusal(records)).toEqual({ paths: [`runs.1.${field}`], rule })
  })

  it("reads 10,000 runs and 1,000 checkpoints, and refuses one more of each", () => {
    const runs = (count: number) =>
      Array.from({ length: count }, (_, i) => aaRun({ repeat_index: i }))
    const checkpoints = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ ...point, elapsed_ms: i }))
    expect(read(...runs(10_000))).toHaveLength(10_000)
    expect(refusal(costScoreRecords(runs(10_001)))).toEqual({ paths: ["runs"], rule: format })
    const [run] = read(aaRun({ checkpoints: checkpoints(1_000) }))
    expect(run?.checkpoints).toHaveLength(1_000)
    expect(refusal(costScoreRecords([aaRun({ checkpoints: checkpoints(1_001) })]))).toEqual({
      paths: ["runs.0.checkpoints"],
      rule: format,
    })
  })

  it("refuses a second run in one slot", () => {
    expect(refusal(costScoreRecords([aaRun(), submittedRun(), aaRun({ score: 0.9 })]))).toEqual({
      paths: ["runs.2"],
      rule: "Only one run can have the same case, arm and repeat.",
    })
  })

  it.each([
    ["no runs", costScoreRecords([]), "runs"],
    [
      "a lower-is-better score",
      { ...costScoreRecords([aaRun()]), score: { name: "s", direction: "lower_is_better" } },
      "score.direction",
    ],
    ["no object", [], ""],
  ])("refuses a file with %s", (_name, records, path) => {
    expect(refusal(records)).toEqual({ paths: [path], rule: format })
  })

  it("names only the format when a file has another one, because its other fields mean nothing", () => {
    const records = {
      ...costScoreRecords([aaRun({ note: 1 })]),
      schema: "goppi.cost_score_records.v2",
    }
    expect(refusal(records)).toEqual({
      paths: ["schema"],
      rule: "This version of Goppi reads only the format goppi.cost_score_records.v1.",
    })
  })
})
