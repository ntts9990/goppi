import { describe, expect, it } from "vitest"

import { aaRun, eur, lasting, submittedRun, summarize, usd } from "./cost-score-fixture.js"

/** The summary of one case. */
function summarizeCase(...runs: readonly object[]) {
  const summary = summarize(...runs)
  const [only, ...others] = summary.cases
  if (only === undefined || others.length > 0) throw new Error("the runs are not one case")
  return { ...summary, only }
}

/** The one pair of a case, which must be compared. */
function comparePair(...runs: readonly object[]) {
  const [pair] = summarizeCase(...runs).only.pairs
  if (pair?.state !== "compared") throw new Error("the pair was not compared")
  return pair
}

const place = (runs: ReturnType<typeof summarizeCase>["only"]["runs"], arm: string, repeat = 0) =>
  runs.find((run) => run.arm === arm && run.repeat_index === repeat)?.frontier

const baseline = { arm: "baseline", repeat_index: 0 }
const candidate = { arm: "candidate", repeat_index: 0 }

describe("cost and score summary: cases that mislead a reader", () => {
  it("shows that equal scores had different costs", () => {
    const { only, pairs } = summarizeCase(
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun({ score: 0.7 }, { cost: usd(9), ...lasting(1) }),
    )
    expect(only.pairs).toMatchObject([
      { higher_score: null, used_more: { cost: "candidate", time: "equal" } },
    ])
    expect(pairs.equal_score).toMatchObject({ pairs: 1, cost: { candidate: 1, equal: 0 } })
    expect(place(only.runs, "baseline")).toEqual({ state: "on_frontier", same_as: null })
    expect(place(only.runs, "candidate")).toEqual({
      state: "not_on_frontier",
      covered_by: baseline,
    })
  })

  it("takes a dominated run off the frontier and names the run that beats it", () => {
    const { only } = summarizeCase(
      aaRun({ score: 0.7, cost: usd(4) }),
      aaRun({ score: 0.6, cost: usd(6), repeat_index: 1 }),
      submittedRun({ score: 0.9 }, { cost: usd(10) }),
    )
    expect(place(only.runs, "baseline", 1)).toEqual({
      state: "not_on_frontier",
      covered_by: baseline,
    })
    expect(only.cost_frontiers).toEqual([
      {
        currency: "USD",
        steps: [
          {
            score: 0.7,
            cost: usd(4),
            runs: [{ ...baseline, provenance: "runner_reported_estimate", acceptance: "reached" }],
          },
          {
            score: 0.9,
            cost: usd(10),
            runs: [
              { ...candidate, provenance: "operator_declared_unverified", acceptance: "reached" },
            ],
          },
        ],
      },
    ])
  })

  it("keeps runs that tie on score and cost together on the frontier", () => {
    const { only } = summarizeCase(
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun({ score: 0.7 }, { cost: usd(4) }),
      aaRun({ score: 0.7, cost: usd(4), repeat_index: 1 }),
    )
    expect(place(only.runs, "baseline")).toEqual({ state: "on_frontier", same_as: candidate })
    expect(place(only.runs, "candidate")).toEqual({ state: "on_frontier", same_as: baseline })
    expect(place(only.runs, "baseline", 1)).toEqual({ state: "on_frontier", same_as: baseline })
    expect(only.cost_frontiers[0]?.steps).toMatchObject([
      { runs: [baseline, candidate, { arm: "baseline", repeat_index: 1 }] },
    ])
  })

  it("does not grow with the square of the runs that tie", () => {
    const size = (count: number) =>
      JSON.stringify(
        summarize(...Array.from({ length: count }, (_, repeat_index) => aaRun({ repeat_index }))),
      ).length
    expect(size(1_000)).toBeLessThan(12 * size(100))
  })

  it("takes the higher score at the lowest cost when two runs cost the same", () => {
    const { only } = summarizeCase(
      aaRun({ score: 0.6, cost: usd(4) }),
      submittedRun({ score: 0.7 }, { cost: usd(4) }),
    )
    expect(only.cost_frontiers[0]?.steps).toMatchObject([{ score: 0.7, runs: [candidate] }])
    expect(place(only.runs, "baseline")).toEqual({
      state: "not_on_frontier",
      covered_by: candidate,
    })
  })

  it("compares nothing when there is a single run", () => {
    const { only, pairs } = summarizeCase(submittedRun({}, { cost: usd(4) }))
    expect(place(only.runs, "candidate")).toEqual({ state: "on_frontier", same_as: null })
    expect(only.pairs).toEqual([
      { repeat_index: 0, state: "not_compared", reason: "no_partner", arms: ["baseline"] },
    ])
    expect(pairs).toMatchObject({ compared: 0, not_compared: { no_partner: 1 } })
  })

  it("has no frontier, and counts every run as left out, when all costs are missing", () => {
    const { only, arms } = summarizeCase(
      aaRun({ cost: "unknown" }),
      submittedRun({ score: 0.9 }),
      submittedRun({ repeat_index: 1, completion: "censored", acceptance: "censored" }),
    )
    expect(only.cost_frontiers).toEqual([])
    expect(only.runs.map((run) => run.frontier)).toEqual(
      only.runs.map(() => ({ state: "left_out", reason: "no_cost" })),
    )
    expect(arms.baseline.left_out_of_frontier).toEqual({ no_cost: 1, not_finished: 0, no_score: 0 })
    expect(arms.candidate.left_out_of_frontier).toEqual({
      no_cost: 2,
      not_finished: 0,
      no_score: 0,
    })
    expect(only.pairs).toMatchObject([
      {
        same_cost: { state: "not_compared", reason: "no_cost", arms: ["baseline", "candidate"] },
        higher_score: { arm: "candidate", cost: "not_comparable" },
      },
      { state: "not_compared", reason: "no_partner" },
    ])
  })

  const cheap = aaRun({ score: 0.7, cost: usd(4), elapsed_ms: 60 * 60_000 })
  const costly = (checkpoints: object[]) =>
    submittedRun({ score: 0.9, checkpoints }, { cost: usd(10), ...lasting(120) })
  const at = (minutes: number, amount: number, score: number) => ({
    elapsed_ms: minutes * 60_000,
    cost: usd(amount),
    score,
  })

  it("shows that a higher score is gone at the same cost and time", () => {
    const pair = comparePair(cheap, costly([at(55, 3.9, 0.7), at(90, 7, 0.85)]))
    expect(pair.higher_score).toEqual({
      arm: "candidate",
      cost: "more_and_not_higher_at_limit",
      time: "more_and_not_higher_at_limit",
      cost_and_time: "not_higher_at_limits",
    })
    expect(pair.end).toMatchObject({ score_difference: 0.2 })
    for (const reading of [pair.same_cost, pair.same_time, pair.same_cost_and_time])
      expect(reading).toMatchObject({
        state: "compared",
        baseline: { score: 0.7, cost: usd(4) },
        candidate: { score: 0.7, cost: usd(3.9), elapsed_ms: 55 * 60_000 },
        score_difference: 0,
      })
    expect(pair.same_cost_and_time).toMatchObject({
      cost_limit: { ...usd(4), provenance: "runner_reported_estimate" },
      time_limit: { elapsed_ms: 60 * 60_000, provenance: "runner_reported_estimate" },
    })
  })

  it("shows that a higher score is still there at the same cost", () => {
    const pair = comparePair(cheap, costly([at(55, 3.9, 0.8)]))
    expect(pair.same_cost).toMatchObject({ score_difference: 0.1 })
    expect(pair.higher_score).toMatchObject({
      cost: "more_and_higher_at_limit",
      cost_and_time: "higher_at_limits",
    })
  })

  it("shows that a higher score is gone only at the two limits together", () => {
    const pair = comparePair(
      aaRun({
        score: 0.7,
        cost: usd(4),
        elapsed_ms: 60 * 60_000,
        checkpoints: [at(40, 2, 0.9)],
      }),
      submittedRun(
        { score: 0.95, checkpoints: [at(45, 4, 0.8)] },
        { cost: usd(8), ...lasting(50) },
      ),
    )
    expect(pair).toMatchObject({
      end: { score_difference: 0.25 },
      same_cost: { score_difference: 0.1 },
      same_time: { score_difference: 0.05 },
      same_cost_and_time: { score_difference: -0.1 },
      higher_score: {
        arm: "candidate",
        cost: "more_and_higher_at_limit",
        time: "same_or_less",
        cost_and_time: "not_higher_at_limits",
      },
    })
  })

  it("shows a higher score within the two limits together, also when it is gone at the same cost", () => {
    const pair = comparePair(
      aaRun({
        score: 0.7,
        cost: usd(4),
        elapsed_ms: 60 * 60_000,
        checkpoints: [at(10, 1, 0.2)],
      }),
      submittedRun({ score: 0.9, checkpoints: [at(20, 3, 0.5)] }, { cost: usd(8), ...lasting(50) }),
    )
    expect(pair).toMatchObject({
      same_cost: { score_difference: -0.2 },
      same_cost_and_time: { score_difference: 0.3 },
      higher_score: {
        arm: "candidate",
        cost: "more_and_not_higher_at_limit",
        time: "same_or_less",
        cost_and_time: "higher_at_limits",
      },
    })
  })

  it("does not estimate a score at the same cost when none was recorded there", () => {
    const pair = comparePair(cheap, costly([]))
    expect(pair.same_cost).toMatchObject({ state: "no_recorded_score", candidate: null })
    expect(pair.same_cost).not.toHaveProperty("score_difference")
    expect(pair.higher_score).toMatchObject({
      cost: "more_and_no_score_at_limit",
      cost_and_time: "no_score_at_limits",
    })
  })

  it("does not take a checkpoint without a cost as one within the cost limit", () => {
    const pair = comparePair(cheap, costly([{ ...at(55, 0, 0.7), cost: "unknown" }]))
    expect(pair.same_cost).toMatchObject({ state: "no_recorded_score", candidate: null })
    expect(pair.same_time).toMatchObject({ candidate: { score: 0.7, cost: null } })
  })

  it("does not take an older score as the answer when the next score has no cost", () => {
    const unknown = (minutes: number, score: number) => ({
      ...at(minutes, 0, score),
      cost: "unknown",
    })
    const pair = comparePair(
      cheap,
      costly([at(10, 0.2, 0.1), unknown(20, 0.85), unknown(50, 0.88), at(70, 9, 0.89)]),
    )
    expect(pair.same_cost).toMatchObject({
      state: "no_recorded_score",
      baseline: { score: 0.7 },
      candidate: null,
    })
    expect(pair.same_cost_and_time).toMatchObject({ state: "no_recorded_score", candidate: null })
    expect(pair.same_time).toMatchObject({ candidate: { score: 0.88, cost: null } })
    expect(pair.higher_score).toMatchObject({ cost: "more_and_no_score_at_limit" })
  })

  it("takes the last score within both limits when the next one has no cost but is too late", () => {
    const pair = comparePair(
      cheap,
      costly([at(55, 3.9, 0.6), { ...at(61, 0, 0.8), cost: "unknown" }]),
    )
    expect(pair.same_cost).toMatchObject({ state: "no_recorded_score", candidate: null })
    expect(pair.same_cost_and_time).toMatchObject({ candidate: { score: 0.6, cost: usd(3.9) } })
  })

  it("takes a score without a cost when a later score is still within the cost limit", () => {
    const atBothLimits = (total: number, ...later: readonly object[]) =>
      comparePair(
        aaRun({
          score: 0.7,
          cost: usd(total),
          elapsed_ms: 120 * 60_000,
          checkpoints: [at(10, 1, 0.1), { ...at(50, 0, 0.6), cost: "unknown" }, ...later],
        }),
        submittedRun(
          { score: 0.9, checkpoints: [at(20, 3, 0.8)] },
          { cost: usd(10), ...lasting(60) },
        ),
      ).same_cost_and_time
    const known = { state: "compared", baseline: { score: 0.6, cost: null } }
    expect(atBothLimits(4)).toMatchObject(known)
    expect(atBothLimits(11, at(90, 10, 0.65))).toMatchObject(known)
    expect(atBothLimits(11, at(90, 10.5, 0.65))).toMatchObject({
      state: "no_recorded_score",
      baseline: null,
    })
  })

  it("uses a score from the end of a run that was recorded at a lower cost than the end", () => {
    const pair = comparePair(cheap, costly([at(10, 1, 0.2), at(120, 4, 0.9)]))
    expect(pair.same_cost).toMatchObject({
      candidate: { score: 0.9, cost: usd(4) },
      score_difference: 0.2,
    })
  })

  it("uses the last score within the limit, not the best one", () => {
    const pair = comparePair(cheap, costly([at(10, 1, 0.95), at(55, 4, 0.6)]))
    for (const reading of [pair.same_cost, pair.same_time, pair.same_cost_and_time])
      expect(reading).toMatchObject({ candidate: { score: 0.6 }, score_difference: -0.1 })
  })

  it("says when the higher score did not use more", () => {
    const pair = comparePair(cheap, submittedRun({ score: 0.9 }, { cost: usd(3), ...lasting(60) }))
    expect(pair.higher_score).toEqual({
      arm: "candidate",
      cost: "same_or_less",
      time: "same_or_less",
      cost_and_time: "no_score_at_limits",
    })
  })

  it("shows that a run was behind at the limit, also when it used less", () => {
    const falling = aaRun({
      score: 0.6,
      cost: usd(10),
      elapsed_ms: 120 * 60_000,
      checkpoints: [at(30, 4, 0.9)],
    })
    const pair = comparePair(
      falling,
      submittedRun({ score: 0.7 }, { cost: usd(5), ...lasting(60) }),
    )
    expect(pair.higher_score).toEqual({
      arm: "candidate",
      cost: "less_and_not_higher_at_limit",
      time: "less_and_not_higher_at_limit",
      cost_and_time: "not_higher_at_limits",
    })
    expect(pair.end).toMatchObject({ score_difference: 0.1 })
    for (const reading of [pair.same_cost, pair.same_time])
      expect(reading).toMatchObject({ baseline: { score: 0.9 }, score_difference: -0.2 })
  })
})

describe("cost and score summary: values that must not mix", () => {
  /** Every amount in the summary, wherever it is. */
  function amounts(value: unknown): number[] {
    if (typeof value !== "object" || value === null) return []
    return Object.entries(value).flatMap(([key, item]) =>
      key === "amount" ? [item as number] : amounts(item),
    )
  }

  it("does not compare, add or convert costs in different currencies", () => {
    const summary = summarizeCase(
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun({ score: 0.9 }, { cost: eur(3) }),
    )
    const { only } = summary
    expect(only.cost_frontiers.map(({ currency }) => currency)).toEqual(["EUR", "USD"])
    expect(only.runs.map((run) => run.frontier.state)).toEqual(["on_frontier", "on_frontier"])
    expect(only.pairs).toMatchObject([
      {
        same_cost: { state: "not_compared", reason: "different_currency" },
        same_cost_and_time: { state: "not_compared", reason: "different_currency" },
        used_more: { cost: "not_comparable" },
        higher_score: { cost: "not_comparable", cost_and_time: "not_comparable" },
      },
    ])
    expect(new Set(amounts(summary))).toEqual(new Set([4, 3]))
  })

  it("keeps a missing time apart from a time of zero", () => {
    const missing = comparePair(aaRun({ elapsed_ms: null }), submittedRun({}, lasting(0)))
    expect(missing.same_time).toEqual({
      state: "not_compared",
      reason: "no_time",
      arms: ["baseline"],
    })
    expect(missing.end.baseline.elapsed_ms).toBeNull()
    const zero = comparePair(aaRun({ elapsed_ms: 0 }), submittedRun({}, lasting(0)))
    expect(zero.used_more.time).toBe("equal")
  })

  it("keeps a recorded cost of zero on the frontier and a missing cost out of it", () => {
    const { only } = summarizeCase(aaRun({ cost: usd(0) }), submittedRun({ score: 0.9 }))
    expect(place(only.runs, "baseline")).toEqual({ state: "on_frontier", same_as: null })
    expect(place(only.runs, "candidate")).toEqual({ state: "left_out", reason: "no_cost" })
  })

  it("does not compare times from different clocks", () => {
    const pair = comparePair(aaRun(), submittedRun({ clock_scope: "queue_to_result" }, lasting(9)))
    expect(pair.same_time).toMatchObject({ reason: "different_clock_scope" })
    expect(pair.used_more.time).toBe("not_comparable")
  })

  it("keeps cases apart", () => {
    const summary = summarize(
      aaRun({ case_id: "a", score: 0.9, cost: usd(1) }),
      aaRun({ case_id: "b", score: 0.1, cost: usd(9) }),
    )
    expect(summary.cases.map(({ runs }) => runs[0]?.frontier.state)).toEqual([
      "on_frontier",
      "on_frontier",
    ])
  })

  it("labels an equal limit as declared when one of the two values is declared", () => {
    for (const [first, second] of [
      [aaRun(), submittedRun({}, { cost: usd(1), ...lasting(1) })],
      [
        submittedRun({ arm: "baseline" }, { cost: usd(1), ...lasting(1) }),
        aaRun({ arm: "candidate" }),
      ],
    ] as const)
      expect(comparePair(first, second).same_cost_and_time).toMatchObject({
        cost_limit: { ...usd(1), provenance: "operator_declared_unverified" },
        time_limit: { elapsed_ms: 60_000, provenance: "operator_declared_unverified" },
      })
  })

  it.each([
    [0.9, 0.7, 0.2],
    [0.3, 0.1, 0.2],
    [1_000_000.1, 1_000_000, 0.1],
    [0.1, 0.3, -0.2],
    [1e-7, 0, 1e-7],
    [0.7, 0.7, 0],
  ])("subtracts scores as decimals: %d - %d", (higher, lower, difference) => {
    const pair = comparePair(aaRun({ score: lower }), submittedRun({ score: higher }))
    expect(pair.end.score_difference).toBe(difference)
  })

  it("gives the same summary for every order of the records", () => {
    const runs = [
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun({ score: 0.7 }, { cost: usd(4) }),
      aaRun({ repeat_index: 1, score: 0.7, cost: usd(4) }),
      submittedRun({ repeat_index: 1, score: 0.9 }, { cost: eur(3) }),
      aaRun({ case_id: "two", cost: "unknown" }),
    ]
    expect(summarize(...runs.toReversed())).toEqual(summarize(...runs))
  })
})

describe("cost and score summary: runs without an accepted end", () => {
  const unfinished = (state: string) => ({ completion: state, acceptance: state })

  it("counts each state of completion and acceptance apart, as Eosa does", () => {
    const { arms, only } = summarizeCase(
      aaRun(),
      aaRun({ repeat_index: 1, acceptance: "failed_before_endpoint" }),
      aaRun({ repeat_index: 2, acceptance: "censored" }),
      aaRun({ repeat_index: 3, acceptance: "missing" }),
      aaRun({ repeat_index: 4, ...unfinished("censored") }),
      aaRun({ repeat_index: 5, ...unfinished("failed_before_endpoint") }),
      aaRun({ repeat_index: 6, ...unfinished("missing"), score: null }),
    )
    expect(arms.baseline).toEqual({
      runs: 7,
      completion: { reached: 4, censored: 1, failed_before_endpoint: 1, missing: 1 },
      acceptance: { reached: 1, censored: 2, failed_before_endpoint: 2, missing: 2 },
      left_out_of_frontier: { no_cost: 0, not_finished: 3, no_score: 0 },
    })
    expect(only.runs.map((run) => run.accepted_frontier)).toEqual([
      { state: "on_frontier", same_as: null },
      ...[1, 2, 3].map(() => ({ state: "left_out", reason: "not_accepted" })),
      ...[4, 5, 6].map(() => ({ state: "left_out", reason: "not_finished" })),
    ])
  })

  it("does not let an unfinished run beat a finished one, on cost or on time", () => {
    const { only } = summarizeCase(
      aaRun({
        score: 0.7,
        cost: usd(4),
        checkpoints: [{ elapsed_ms: 10, cost: usd(1), score: 0.2 }],
      }),
      submittedRun({ ...unfinished("censored"), score: 0.9 }, { cost: usd(1), ...lasting(0) }),
    )
    expect(only.cost_frontiers).toMatchObject([{ steps: [{ score: 0.7, runs: [baseline] }] }])
    expect(only.time_frontiers).toMatchObject([{ steps: [{ score: 0.2 }, { score: 0.7 }] }])
  })

  it("does not let a run that was not accepted beat an accepted run", () => {
    const { only } = summarizeCase(
      aaRun({ score: 0.7, cost: usd(4) }),
      submittedRun({ score: 0.9, acceptance: "failed_before_endpoint" }, { cost: usd(2) }),
    )
    expect(only.runs).toMatchObject([
      {
        frontier: { state: "not_on_frontier", covered_by: candidate },
        accepted_frontier: { state: "on_frontier" },
      },
      {
        frontier: { state: "on_frontier" },
        accepted_frontier: { state: "left_out", reason: "not_accepted" },
      },
    ])
    expect(only.cost_frontiers).toMatchObject([
      { steps: [{ runs: [{ ...candidate, acceptance: "failed_before_endpoint" }] }] },
    ])
  })

  it("compares a finished run that was not accepted, and says which run that is", () => {
    const { only, pairs } = summarizeCase(
      aaRun({ score: 0.7 }),
      submittedRun({ score: 0.9, acceptance: "failed_before_endpoint" }),
      aaRun({ repeat_index: 1 }),
      submittedRun({ repeat_index: 1 }),
    )
    expect(only.pairs).toMatchObject([
      { higher_score: { arm: "candidate" }, not_accepted: ["candidate"] },
      { not_accepted: [] },
    ])
    expect(pairs).toMatchObject({ compared: 2, compared_with_run_not_accepted: 1 })
  })

  it("compares no pair that has an unfinished run or a run without a score", () => {
    const { only, pairs } = summarizeCase(
      aaRun(),
      submittedRun({ ...unfinished("censored"), score: 0.9 }, { cost: usd(1) }),
      aaRun({ repeat_index: 1, score: null }),
      submittedRun({ repeat_index: 1 }, { cost: usd(1) }),
    )
    expect(only.pairs).toEqual([
      { repeat_index: 0, state: "not_compared", reason: "not_finished", arms: ["candidate"] },
      { repeat_index: 1, state: "not_compared", reason: "no_score", arms: ["baseline"] },
    ])
    expect(pairs.not_compared).toEqual({ no_partner: 0, not_finished: 1, no_score: 1 })
    expect(place(only.runs, "baseline", 1)).toEqual({ state: "left_out", reason: "no_score" })
  })
})

describe("cost and score summary: scores over time", () => {
  it("draws the best recorded score by time from the checkpoints and the end of each run", () => {
    const { only } = summarizeCase(
      aaRun({ score: 0.7, elapsed_ms: 100 }),
      aaRun({
        repeat_index: 1,
        score: 0.8,
        elapsed_ms: 300,
        checkpoints: [
          { elapsed_ms: 50, cost: "unknown", score: 0.4 },
          { elapsed_ms: 150, cost: "unknown", score: 0.6 },
        ],
      }),
      aaRun({ repeat_index: 2, score: 0.9, elapsed_ms: null }),
    )
    const run = (repeat_index: number) => [
      {
        arm: "baseline",
        repeat_index,
        provenance: "runner_reported_estimate",
        acceptance: "reached",
      },
    ]
    expect(only.time_frontiers).toEqual([
      {
        clock_scope: "start_to_result",
        steps: [
          { score: 0.4, elapsed_ms: 50, runs: run(1) },
          { score: 0.7, elapsed_ms: 100, runs: run(0) },
          { score: 0.8, elapsed_ms: 300, runs: run(1) },
        ],
      },
    ])
  })

  it("keeps the times of two clocks in two tables", () => {
    const checkpoints = [{ elapsed_ms: 10, cost: "unknown", score: 0.1 }]
    const { only } = summarizeCase(
      aaRun({ score: 0.6, elapsed_ms: 200, checkpoints }),
      submittedRun({ clock_scope: "queue_to_result", score: 0.9, checkpoints }, lasting(1)),
    )
    expect(only.time_frontiers).toMatchObject([
      {
        clock_scope: "queue_to_result",
        steps: [{ runs: [candidate] }, { score: 0.9, runs: [candidate] }],
      },
      {
        clock_scope: "start_to_result",
        steps: [{ runs: [baseline] }, { score: 0.6, runs: [baseline] }],
      },
    ])
  })

  it("names a run once when it has a checkpoint at its end", () => {
    const { only } = summarizeCase(
      aaRun({ checkpoints: [{ elapsed_ms: 60_000, cost: usd(0.5), score: 0.5 }] }),
    )
    expect(only.time_frontiers).toMatchObject([
      { steps: [{ elapsed_ms: 60_000, runs: [baseline] }] },
    ])
    expect(only.time_frontiers[0]?.steps[0]?.runs).toHaveLength(1)
  })

  it("draws none when no finished run has a score from before its end", () => {
    expect(summarizeCase(aaRun(), submittedRun()).only.time_frontiers).toEqual([])
  })
})
