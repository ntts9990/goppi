import { describe, expect, it } from "vitest"

import { renderCostScoreMarkdown } from "../../src/report/cost-score-markdown.js"
import {
  aaRun,
  eur,
  lasting,
  submittedRun,
  summarize,
  usd,
} from "../measurement/cost-score-fixture.js"

const render = (...runs: readonly object[]) =>
  renderCostScoreMarkdown(summarize(...runs), { file_sha256: `sha256:${"0".repeat(64)}` })

/** The lines from one that starts with `first` up to the next empty line. */
function block(report: string, first: string): string[] {
  const lines = report.split("\n")
  const start = lines.findIndex((line) => line.startsWith(first))
  if (start < 0) throw new Error(`the report has no line that starts with ${first}`)
  return lines.slice(start, lines.indexOf("", start))
}

const unfinished = { completion: "censored", acceptance: "censored" }
const mixed = render(
  aaRun({ score: 0.7, cost: usd(4), elapsed_ms: 3_600_000 }),
  submittedRun(
    {
      score: 0.9,
      checkpoints: [{ elapsed_ms: 3_300_000, cost: usd(3.9), score: 0.7 }],
    },
    { cost: usd(10), agent_count: 8, agent_hours: 16, ...lasting(120) },
  ),
  aaRun({ repeat_index: 1, score: 0.7, cost: usd(6.25), acceptance: "failed_before_endpoint" }),
  submittedRun({ repeat_index: 1, score: 0.95 }),
  aaRun({ repeat_index: 2, score: 0.6, cost: "unknown", elapsed_ms: null }),
  submittedRun({ repeat_index: 2, score: 0.8 }, { cost: eur(3), agent_count: 1 }),
  submittedRun({ repeat_index: 3, score: null, ...unfinished }, { cost: usd(12), ...lasting(210) }),
)

/** The four lines that answer the question of the report for the pairs with a higher score. */
const answers = (report: string) => block(report, "- Not known: ")
/** The rows for the pairs whose higher score is not there at a limit. */
const lostRows = (report: string) => block(report, "| Case | Repeat |").slice(2)

const minutes = (count: number) => count * 60_000
const at = (minute: number, amount: number, score: number) => ({
  elapsed_ms: minutes(minute),
  cost: usd(amount),
  score,
})

describe("cost and score report", () => {
  it("says first that nobody checked the records file, and what each label means", () => {
    expect(mixed.slice(0, mixed.indexOf("\n\n## ")).split("\n")).toEqual([
      "# Goppi cost and score report",
      "",
      "The user supplied the records file. Goppi did not check who made it or if its values are correct.",
      "This report describes the recorded runs. It makes no decision, and it computes no interval or test.",
      "",
      `- Records file: \`sha256:${"0".repeat(64)}\``,
      "- Score: `hidden_tests_passed`. A higher score is better. The scores come from the records file. This report did not grade the runs.",
      "- Runs: 3 baseline and 4 candidate, in 1 case",
      "- `operator_declared_unverified`: the submitter declared this value, and nobody verified it. It is not a basis for a verdict.",
      "- `runner_reported_estimate`: according to the records file, the runner reported this value. It is an estimate, not a provider bill.",
    ])
  })

  it("answers for each pair before all detail, and says first what is not known", () => {
    expect(answers(mixed)).toEqual([
      "- Not known: 2 of 3 pairs at the same cost, and 2 of 3 at the same time. Next action: give the two runs of a pair costs in one currency and times on one clock.",
      "- Not higher: 1 of 3 pairs at the same cost, and 1 of 3 at the same time.",
      "- Also higher, or the run did not use more: 0 of 3 pairs at the same cost, and 0 of 3 at the same time.",
      "- At the same cost and time together: not known in 2 of 3 pairs, not higher in 1, and also higher in 0.",
    ])
    const order = [
      "- Not known: ",
      "| The run with the higher score",
      "| Case | Repeat |",
      "## Case ",
    ]
    const places = order.map((text) => mixed.indexOf(text))
    expect(places).toEqual(places.toSorted((a, b) => a - b))
    expect(places).not.toContain(-1)
    expect(lostRows(mixed)).toEqual([
      "| `one` | 0 | The end of each run | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0.9 | 10 USD, 2 h (`operator_declared_unverified`) | +0.2 |",
      "| `one` | 0 | The same cost: at most 4 USD (`runner_reported_estimate`) | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0.7 | 3.9 USD, 55 min (`operator_declared_unverified`) | 0 |",
      "| `one` | 0 | The same time: at most 1 h (`runner_reported_estimate`) | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0.7 | 3.9 USD, 55 min (`operator_declared_unverified`) | 0 |",
      "| `one` | 0 | The same cost and time: at most 4 USD (`runner_reported_estimate`) and 1 h (`runner_reported_estimate`) | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0.7 | 3.9 USD, 55 min (`operator_declared_unverified`) | 0 |",
    ])
  })

  it("does not say that a higher score is there when the records do not show it", () => {
    const report = render(
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun({ score: 0.9 }, { cost: usd(40), ...lasting(2) }),
    )
    expect(answers(report)).toEqual([
      "- Not known: 1 of 1 pair at the same cost, and 1 of 1 at the same time. Next action: record scores during the runs, each with its cost and its time (`checkpoints`).",
      "- Not higher: 0 of 1 pair at the same cost, and 0 of 1 at the same time.",
      "- Also higher, or the run did not use more: 0 of 1 pair at the same cost, and 0 of 1 at the same time.",
      "- At the same cost and time together: not known in 1 of 1 pair, not higher in 0, and also higher in 0.",
    ])
    expect(report).toContain(
      "It cost more. The records do not show its score at the same cost, so it is not known if its score was higher there.",
    )
    expect(report).toContain(
      "| The same cost: at most 4 USD (`runner_reported_estimate`) | 0.7 | 4 USD, 1 min (`runner_reported_estimate`) | not known | - | not known |",
    )
  })

  it("says that the higher score is there only when all pairs were checked", () => {
    const report = render(
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun(
        { score: 0.9, checkpoints: [{ ...at(0, 4, 0.8), elapsed_ms: 1 }] },
        { cost: usd(10), ...lasting(1) },
      ),
      aaRun({
        repeat_index: 1,
        score: 0.7,
        cost: usd(4),
        checkpoints: [{ ...at(0, 3, 0.6), elapsed_ms: 1 }],
      }),
      submittedRun({ repeat_index: 1, score: 0.9 }, { cost: usd(3), ...lasting(1) }),
    )
    expect(answers(report)).toEqual([
      "- Not known: 0 of 2 pairs at the same cost, and 0 of 2 at the same time.",
      "- Not higher: 0 of 2 pairs at the same cost, and 0 of 2 at the same time.",
      "- Also higher, or the run did not use more: 2 of 2 pairs at the same cost, and 2 of 2 at the same time.",
      "- At the same cost and time together: not known in 0 of 2 pairs, not higher in 0, and also higher in 2.",
    ])
    expect(report).not.toContain("| Case | Repeat |")
  })

  it("explains why a run that did not use more is not counted as not known", () => {
    const report = render(
      aaRun({ score: 0.7, cost: usd(10), elapsed_ms: minutes(120) }),
      submittedRun({ score: 0.9 }, { cost: usd(4), ...lasting(60) }),
    )
    expect(report).toMatch(/\| The same cost: at most 4 USD .* \| not known \| - \| 0\.9 \|/)
    expect(answers(report)).toEqual([
      "- Not known: 0 of 1 pair at the same cost, and 0 of 1 at the same time.",
      "- Not higher: 0 of 1 pair at the same cost, and 0 of 1 at the same time.",
      "- Also higher, or the run did not use more: 1 of 1 pair at the same cost, and 1 of 1 at the same time.",
      "- At the same cost and time together: not known in 1 of 1 pair, not higher in 0, and also higher in 0. Next action: record scores during the runs, each with its cost and its time (`checkpoints`).",
    ])
    expect(report).toContain(
      "If the score of the other run at a limit is not known, a run that did not use more counts in the third line, not in the first.",
    )
  })

  it("gives one next action, also when only the line for both limits has a score that is not known", () => {
    const actions = (report: string) =>
      answers(report).map((line) => line.split(" Next action: ")[1] ?? null)
    const record = "record scores during the runs, each with its cost and its time (`checkpoints`)."
    const cheaperButSlower = [
      aaRun({ score: 0.7, cost: usd(4), elapsed_ms: minutes(60) }),
      submittedRun(
        { score: 0.9, checkpoints: [at(50, 2, 0.8)] },
        { cost: usd(3), ...lasting(120) },
      ),
    ]
    expect(actions(render(...cheaperButSlower))).toEqual([null, null, null, record])

    const baselineCheaperAndFaster = [
      aaRun({ repeat_index: 2, score: 0.9, cost: usd(4), elapsed_ms: minutes(60) }),
      submittedRun({ repeat_index: 2, score: 0.7 }, { cost: usd(10), ...lasting(120) }),
    ]
    expect(actions(render(...baselineCheaperAndFaster))).toEqual([null, null, null, record])

    const nothingUnknown = [
      aaRun({ repeat_index: 3, score: 0.7, cost: usd(4), elapsed_ms: minutes(60) }),
      submittedRun(
        { repeat_index: 3, score: 0.9, checkpoints: [at(50, 3, 0.8)] },
        { cost: usd(10), ...lasting(120) },
      ),
    ]
    expect(actions(render(...nothingUnknown))).toEqual([null, null, null, null])
    const both = render(...baselineCheaperAndFaster, ...nothingUnknown)
    expect(answers(both)[3]).toContain("not known in 1 of 2 pairs")
    expect(actions(both)).toEqual([null, null, null, record])

    const noUse = [
      aaRun({ repeat_index: 1, score: 0.7 }),
      submittedRun({ repeat_index: 1, score: 0.9 }),
    ]
    expect(actions(render(...cheaperButSlower, ...noUse))).toEqual([
      "give the two runs of a pair costs in one currency and times on one clock.",
      null,
      null,
      null,
    ])
  })

  it("has no answer when it compared no pair or when all scores are equal", () => {
    const none = render(
      aaRun(),
      submittedRun({ ...unfinished }),
      aaRun({ repeat_index: 1, score: null }),
      submittedRun({ repeat_index: 1 }),
      aaRun({ repeat_index: 2 }),
    )
    expect(block(none, "A pair is ")).toEqual([
      "A pair is the baseline run and the candidate run of the same case and repeat. This report compared 0 of 3 pairs.",
      "- Not compared: 1, because one run of the pair is not in the records.",
      "- Not compared: 1, because a run did not finish.",
      "- Not compared: 1, because a run has no score.",
    ])
    expect(none).toContain(
      "The answer is not known, because this report compared no pair. Next action: record a finished run with a score for each arm of the same case and repeat.",
    )
    const equal = render(aaRun(), submittedRun({}, { cost: usd(9), ...lasting(1) }))
    expect(equal).toContain(
      "In each compared pair, the two scores at the end are equal, so no run has the higher score there.",
    )
    for (const report of [none, equal]) expect(report).not.toContain("Its score at the limits")
  })

  it("agrees with its table when a run used less and was behind at the same cost", () => {
    const report = render(
      aaRun({
        score: 0.6,
        cost: usd(10),
        elapsed_ms: minutes(120),
        checkpoints: [at(30, 4, 0.9)],
      }),
      submittedRun({ score: 0.7 }, { cost: usd(5), ...lasting(60) }),
    )
    expect(answers(report)[1]).toBe(
      "- Not higher: 1 of 1 pair at the same cost, and 1 of 1 at the same time.",
    )
    expect(lostRows(report).map((row) => row.split(" | ").at(-1))).toEqual([
      "+0.1 |",
      "-0.2 |",
      "-0.2 |",
      "-0.2 |",
    ])
    expect(report).toContain(
      "Repeat 0: the candidate has the higher score at the end. It cost less. At the same cost its score was not higher. It took less time. At the same time its score was not higher. At the same cost and time together, its score was not higher.\n",
    )
  })

  it("names a pair whose higher score is not there only at the same time", () => {
    const report = render(
      aaRun({ score: 0.7, cost: usd(4), elapsed_ms: minutes(60) }),
      submittedRun(
        { score: 0.9, checkpoints: [at(50, 2, 0.6)] },
        { cost: usd(3), ...lasting(120) },
      ),
    )
    expect(answers(report).slice(1)).toEqual([
      "- Not higher: 0 of 1 pair at the same cost, and 1 of 1 at the same time.",
      "- Also higher, or the run did not use more: 1 of 1 pair at the same cost, and 0 of 1 at the same time.",
      "- At the same cost and time together: not known in 1 of 1 pair, not higher in 0, and also higher in 0. Next action: record scores during the runs, each with its cost and its time (`checkpoints`).",
    ])
    expect(lostRows(report)).toEqual([
      expect.stringMatching(/^\| `one` \| 0 \| The end of each run \| .* \| \+0\.2 \|$/),
      expect.stringMatching(/^\| `one` \| 0 \| The same time: at most 1 h .* \| -0\.1 \|$/),
    ])
  })

  it("says the same as the data about the two limits together", () => {
    // In the first two pairs, `late` is ahead at 4 USD (0.8 and 0.7) and at 50 min (0.95 and 0.9).
    // Within both limits together it is behind (0.8 and 0.9).
    const early = { score: 0.7, checkpoints: [at(40, 2, 0.9)] }
    const late = { score: 0.95, checkpoints: [at(45, 4, 0.8)] }
    const runs = [
      aaRun({ ...early, cost: usd(4), elapsed_ms: minutes(60) }),
      submittedRun(late, { cost: usd(8), ...lasting(50) }),
      aaRun({ repeat_index: 1, ...late, cost: usd(8), elapsed_ms: minutes(50) }),
      submittedRun({ repeat_index: 1, ...early }, { cost: usd(4), ...lasting(60) }),
      aaRun({ repeat_index: 2, score: 0.7, cost: usd(4), elapsed_ms: minutes(60) }),
      submittedRun({ repeat_index: 2, ...late }, { cost: usd(8), ...lasting(90) }),
      aaRun({ repeat_index: 3, score: 0.9, cost: usd(8), elapsed_ms: minutes(60) }),
      submittedRun({ repeat_index: 3, score: 0.7 }, { cost: usd(4), ...lasting(60) }),
      aaRun({ repeat_index: 4, score: 0.7, cost: usd(4) }),
      submittedRun({ repeat_index: 4, ...late }, { cost: usd(8) }),
    ]
    const { cases, pairs } = summarize(...runs)
    const codes = cases.flatMap((item) =>
      item.pairs.map((pair) => (pair.state === "compared" ? pair.higher_score : null)),
    )
    const higher = "more_and_higher_at_limit"
    expect(codes).toEqual([
      {
        arm: "candidate",
        cost: higher,
        time: "same_or_less",
        cost_and_time: "not_higher_at_limits",
      },
      {
        arm: "baseline",
        cost: higher,
        time: "same_or_less",
        cost_and_time: "not_higher_at_limits",
      },
      { arm: "candidate", cost: higher, time: higher, cost_and_time: "higher_at_limits" },
      {
        arm: "baseline",
        cost: "more_and_no_score_at_limit",
        time: "same_or_less",
        cost_and_time: "no_score_at_limits",
      },
      { arm: "candidate", cost: higher, time: "not_comparable", cost_and_time: "not_comparable" },
    ])
    const report = render(...runs)
    const pairTexts = report.split("\n").filter((line) => line.startsWith("Repeat "))
    expect(pairTexts.map((text) => text.slice(text.lastIndexOf(". ") + 2))).toEqual([
      "At the same cost and time together, its score was not higher.",
      "At the same cost and time together, its score was not higher.",
      "At the same cost and time together, its score was also higher.",
      "The records do not show both scores at the same cost and time together.",
      "The runs cannot be compared at the same cost and time together.",
    ])
    expect(pairs.higher_score.baseline.cost_and_time).toEqual({
      higher_at_limits: 0,
      not_higher_at_limits: 1,
      no_score_at_limits: 1,
      not_comparable: 0,
    })
    expect(pairs.higher_score.candidate.cost_and_time).toEqual({
      higher_at_limits: 1,
      not_higher_at_limits: 1,
      no_score_at_limits: 0,
      not_comparable: 1,
    })
    expect(answers(report)).toEqual([
      expect.stringMatching(/^- Not known: 1 of 5 pairs at the same cost, and 1 of 5 at the same/),
      "- Not higher: 0 of 5 pairs at the same cost, and 0 of 5 at the same time.",
      "- Also higher, or the run did not use more: 4 of 5 pairs at the same cost, and 4 of 5 at the same time.",
      "- At the same cost and time together: not known in 2 of 5 pairs, not higher in 2, and also higher in 1.",
    ])
    expect(lostRows(report)).toEqual([
      expect.stringMatching(/\| 0 \| The end of each run \| .* \| \+0\.25 \|$/),
      expect.stringMatching(
        /\| 0 \| The same cost and time: at most 4 USD .* and 50 min .* \| -0\.1 \|$/,
      ),
      expect.stringMatching(/\| 1 \| The end of each run \| .* \| -0\.25 \|$/),
      expect.stringMatching(
        /\| 1 \| The same cost and time: at most 4 USD .* and 50 min .* \| \+0\.1 \|$/,
      ),
    ])
  })

  it("shows where a score was recorded, because that can be far below the limit", () => {
    const report = render(
      aaRun({ score: 0.7, cost: usd(4), elapsed_ms: minutes(60) }),
      submittedRun({ score: 0.9, checkpoints: [at(0, 0, 0)] }, { cost: usd(4.5), ...lasting(61) }),
    )
    expect(report).toContain(
      "The score of a run at a limit is its last recorded score within that limit, not its best one. Look at the recorded cost and time, because they can be far below the limit.",
    )
    expect(lostRows(report)[1]).toBe(
      "| `one` | 0 | The same cost: at most 4 USD (`runner_reported_estimate`) | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0 | 0 USD, 0 s (`operator_declared_unverified`) | -0.7 |",
    )
  })

  it("counts pairs by the run with the higher score, and says that the numbers are pairs", () => {
    const report = render(
      aaRun({ score: 0.9, cost: usd(9), checkpoints: [{ ...at(0, 2, 0.5), elapsed_ms: 1 }] }),
      submittedRun({ score: 0.7 }, { cost: usd(4), ...lasting(1) }),
      aaRun({ repeat_index: 1, score: 0.9, cost: usd(2), elapsed_ms: null }),
      submittedRun({ repeat_index: 1, score: 0.7 }, { cost: usd(4), ...lasting(1) }),
      aaRun({ repeat_index: 2, score: 0.7, cost: usd(4) }),
      submittedRun({ repeat_index: 2, score: 0.9 }, { cost: usd(9), ...lasting(1) }),
    )
    expect(report).toContain(
      "In 3 compared pairs, one run has the higher score at the end: the candidate in 1 and the baseline in 2. Its score at the limits:",
    )
    expect(report).toContain(
      "Each number in the next table is a number of pairs, not a cost or a time. The first row has all pairs.",
    )
    expect(block(report, "| The run with the higher score at the end |")).toEqual([
      "| The run with the higher score at the end | Candidate: cost | Candidate: time | Baseline: cost | Baseline: time |",
      "| --- | ---: | ---: | ---: | ---: |",
      "| All pairs with a higher score | 1 | 1 | 2 | 2 |",
      "| Used more. At the same limit its score was not higher | 0 | 0 | 1 | 0 |",
      "| Used less, but at the same limit its score was not higher | 0 | 0 | 0 | 0 |",
      "| Used more. At the same limit its score was also higher | 0 | 0 | 0 | 0 |",
      "| Used more. Its score at the same limit is not known | 1 | 0 | 0 | 0 |",
      "| Did not use more | 0 | 1 | 1 | 1 |",
      "| Cannot be compared | 0 | 0 | 0 | 1 |",
    ])
    expect(answers(report).slice(1)).toEqual([
      "- Not higher: 1 of 3 pairs at the same cost, and 0 of 3 at the same time.",
      "- Also higher, or the run did not use more: 1 of 3 pairs at the same cost, and 2 of 3 at the same time.",
      "- At the same cost and time together: not known in 2 of 3 pairs, not higher in 1, and also higher in 0.",
    ])
    expect(lostRows(report).map((row) => row.split(" | ").at(-1))).toEqual([
      "-0.2 |",
      "+0.2 |",
      "+0.2 |",
    ])
  })

  it("draws the cost frontier with a label for who reported each cost", () => {
    expect(block(mixed, "```text")).toEqual([
      "```text",
      "score",
      "  0.9 |                                               *| candidate 0 (operator_declared_unverified)",
      "  0.7 |                   *---------o----------------- | baseline 0, baseline 1! (runner_reported_estimate)",
      "      +------------------------------------------------+",
      "       0                                              10 USD (operator_declared_unverified)",
      "* on the cost frontier   o not on it   - highest final score for at most that cost",
      "! not recorded as accepted",
      "```",
    ])
  })

  it("draws a score that another run beats without the mark of the frontier", () => {
    const report = render(
      aaRun({ score: 0.7, cost: usd(4) }),
      aaRun({ repeat_index: 1, score: 0.6, cost: usd(6) }),
      submittedRun({ score: 0.9 }, { cost: usd(10) }),
    )
    expect(block(report, "score").slice(1, 4)).toEqual([
      `  0.9 |${" ".repeat(47)}*| candidate 0 (operator_declared_unverified)`,
      `  0.7 |${" ".repeat(19)}*${"-".repeat(27)} | baseline 0 (runner_reported_estimate)`,
      `  0.6 |${" ".repeat(28)}o${" ".repeat(19)}| baseline 1 (runner_reported_estimate)`,
    ])
  })

  it("draws one mark for a tie and one for a frontier where every cost is zero", () => {
    const tie = render(aaRun({ cost: usd(0) }), submittedRun({}, { cost: usd(0) }))
    expect(block(tie, "score")[1]).toBe(
      `  0.5 |*${"-".repeat(47)}| baseline 0, candidate 0 (operator_declared_unverified, runner_reported_estimate)`,
    )
    expect(tie).toContain("| on it, with the same cost and score as candidate 0 |")
    expect(tie).toContain("| on it, with the same cost and score as baseline 0 |")
  })

  it("puts a label after every cost and every time, in the same table cell", () => {
    const value = String.raw`(?:[\d.]+ (?:USD|EUR)|\d+ h(?: \d+ min)?|\d+ (?:min|s))\b`
    const labelled = new RegExp(
      String.raw`${value}(?:, [^|()]+)? \(\x60?(?:operator_declared_unverified|runner_reported_estimate)`,
      "g",
    )
    const values = mixed.match(new RegExp(value, "g")) ?? []
    const covered = (mixed.match(labelled) ?? []).flatMap(
      (text) => text.match(new RegExp(value, "g")) ?? [],
    )
    expect(values.length).toBeGreaterThan(30)
    expect(covered).toEqual(values)
    for (const declared of ["10 USD", "3.9 USD", "12 USD", "3 EUR", "2 h", "3 h 30 min"])
      expect(mixed).toMatch(
        new RegExp(String.raw`${declared}[^|()]* \(\x60?operator_declared_unverified`),
      )
    expect(mixed).not.toMatch(/(?:10|3\.9|12) USD[^|()]* \(`?runner_reported_estimate/)
  })

  it("prints only costs that are in the records, so none is a sum or a conversion", () => {
    const amounts = new Set(mixed.match(/[\d.]+ (?:USD|EUR)/g))
    expect(amounts).toEqual(new Set(["4 USD", "10 USD", "3.9 USD", "6.25 USD", "3 EUR", "12 USD"]))
  })

  it("shows a missing cost and a missing time in words, never as zero", () => {
    expect(mixed).toContain(
      "| candidate 1 | finished, accepted | 0.95 | no cost (not declared) | no time (not declared) | left out: no cost | left out: no cost |",
    )
    expect(mixed).toContain(
      "| baseline 2 | finished, accepted | 0.6 | no cost (unknown) | no time (unknown) |",
    )
    expect(mixed).toContain(
      "| 3 EUR (`operator_declared_unverified`) | no time (not declared), 1 agent (",
    )
    expect(mixed).not.toMatch(/\b0 (?:USD|EUR|s|min|h)\b/)
    expect(mixed).toContain("`no cost` does not mean that the run was free.")
    expect(mixed).toContain(
      "The cost frontier holds the finished runs of a case that no other finished",
    )
    expect(mixed).toContain("the lowest cost of the runs that it does not leave out")
    expect(mixed).toContain("the highest score of these runs")
  })

  it("does not say that a cost was not declared when the submission says that it is unknown", () => {
    const report = render(
      aaRun({ elapsed_ms: minutes(60) }),
      submittedRun(
        { score: 0.9, checkpoints: [{ ...at(30, 0, 0.4), cost: "unknown" }] },
        { cost: usd(4), ...lasting(120) },
      ),
    )
    expect(report).toContain(
      "| 0.4 | no recorded cost, 30 min (`operator_declared_unverified`) | -0.1 |",
    )
    expect(report).not.toContain("not declared)")
  })

  it("explains each term that a reader can misread", () => {
    const terms = block(mixed, "- Not known: the records").map((line) => line.split(":")[0])
    expect(terms).toEqual([
      "- Not known",
      "- Cost frontier",
      "- Attempts",
      "- Chart",
      "- Best recorded score by time",
      "- Missing values",
      "- Currency and clock",
      "- Agents",
      "- Cases",
    ])
  })

  it("shows a recorded zero as zero", () => {
    const report = render(aaRun({ cost: usd(0), elapsed_ms: 0 }))
    expect(report).toContain(
      "| 0 USD (`runner_reported_estimate`) | 0 s (`runner_reported_estimate`) |",
    )
  })

  it("says how many runs the frontier leaves out, and counts each kind of end apart", () => {
    expect(mixed).toContain("The cost frontier leaves out 3 of 7 runs.")
    expect(block(mixed, "| Runs | Baseline | Candidate |").slice(2)).toEqual([
      "| All | 3 | 4 |",
      "| End: finished, accepted | 2 | 3 |",
      "| End: finished, not accepted | 1 | 0 |",
      "| End: finished, not accepted when last observed | 0 | 0 |",
      "| End: finished, acceptance not recorded | 0 | 0 |",
      "| End: not finished when last observed | 0 | 1 |",
      "| End: failed before it finished | 0 | 0 |",
      "| End: not recorded | 0 | 0 |",
      "| Left out of the cost frontier: no cost | 1 | 1 |",
      "| Left out of the cost frontier: not finished | 0 | 1 |",
      "| Left out of the cost frontier: no score | 0 | 0 |",
    ])
  })

  it("says that a run is not recorded as accepted wherever it uses the score of that run", () => {
    expect(mixed).toContain("- In 1 of the compared pairs, a run is not recorded as accepted.")
    expect(mixed).toMatch(/^Repeat 1: .* Not recorded as accepted: baseline\.$/m)
    const lost = render(
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun(
        {
          score: 0.9,
          acceptance: "missing",
          checkpoints: [{ elapsed_ms: 1, cost: usd(4), score: 0.7 }],
        },
        { cost: usd(10) },
      ),
    )
    expect(lostRows(lost)[0]).toBe(
      "| `one` | 0 | The end of each run | 0.7 | 4 USD, 1 min (`runner_reported_estimate`) | 0.9, not recorded as accepted | 10 USD (`operator_declared_unverified`), no recorded time | +0.2 |",
    )
    expect(render(submittedRun({ acceptance: "missing" }, { cost: usd(4) }))).toContain(
      "Only candidate 0 (not recorded as accepted) has a score and a cost in USD",
    )
    expect(render(aaRun(), submittedRun())).not.toMatch(/not recorded as accepted/i)
  })

  it("compares nothing across currencies and says why", () => {
    const report = render(aaRun({ cost: usd(4) }), submittedRun({ score: 0.9 }, { cost: eur(3) }))
    expect(report).toContain(
      "| The same cost | - | - | - | - | not compared: the currencies are different |",
    )
    expect(report).toContain(
      "Only candidate 0 has a score and a cost in EUR: 0.9 for 3 EUR (`operator_declared_unverified`).",
    )
    expect(report).toContain(
      "Only baseline 0 has a score and a cost in USD: 0.5 for 4 USD (`runner_reported_estimate`).",
    )
  })

  it("shows that equal scores had different costs", () => {
    const report = render(
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun({ score: 0.7 }, { cost: usd(9), ...lasting(1) }),
    )
    expect(report).toContain(
      "- Equal scores at the end: 1. The candidate cost more in 1, and the baseline cost more in 0. The costs are equal in 0 and cannot be compared in 0.",
    )
    expect(report).toContain(
      "Repeat 0: both runs have the same score at the end. The candidate cost more. The times are equal.",
    )
    expect(report).toContain("not on it: baseline 0 has 0.7 for 4 USD (`runner_reported_estimate`)")
  })

  it("explains a case with a single run and a case where all costs are missing", () => {
    const single = render(submittedRun({}, { cost: usd(4) }))
    expect(single).toContain("There is no other run to compare it with.")
    expect(single).toContain(
      "Repeat 0: not compared, because one run of the pair is not in the records (baseline).",
    )
    const costless = render(aaRun({ cost: "unknown" }), submittedRun())
    expect(costless).toContain("The cost frontier leaves out 2 of 2 runs.")
    expect(costless).toContain(
      "No cost frontier: no finished run in this case has both a cost and a score.",
    )
    expect(costless).toContain("not compared: no cost for the baseline and the candidate |")
    expect(costless).not.toContain("```text")
  })

  it("gives the best recorded score by time, with the label beside the time", () => {
    expect(block(mixed, "| Time | Score | Run |").slice(2)).toEqual([
      "| 1 min (`runner_reported_estimate`) | 0.7 | baseline 1 (not recorded as accepted) |",
      "| 2 h (`operator_declared_unverified`) | 0.9 | candidate 0 |",
    ])
  })

  it("names each run whose score is in no time table, also when it has another clock", () => {
    const report = render(
      aaRun({ checkpoints: [{ ...at(0, 1, 0.1), elapsed_ms: 1 }] }),
      submittedRun({ clock_scope: "queue_to_result" }),
      aaRun({ repeat_index: 1, ...unfinished, score: null, checkpoints: [at(0, 1, 0.8)] }),
      submittedRun({ repeat_index: 1, ...unfinished, score: null }),
    )
    expect(report).toContain(
      "Final scores that are in no time table, because the run has no time: candidate 0.",
    )
    expect(report).toContain(
      "Scores that are in no time table, because the run did not finish: baseline 1.",
    )
    const many = render(
      aaRun({ checkpoints: [{ ...at(0, 1, 0.1), elapsed_ms: 1 }] }),
      ...[0, 1, 2, 3].map((repeat_index) => submittedRun({ repeat_index })),
    )
    expect(many).toContain(
      "because the run has no time: candidate 0, candidate 1, candidate 2 and 1 more.",
    )
  })
})
