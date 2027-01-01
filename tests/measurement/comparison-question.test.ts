import { describe, expect, it } from "vitest"

import {
  answerComparisonQuestion,
  type ComparisonAnswer,
  comparisonCasesNeeded,
  comparisonConclusion,
  comparisonPlanNotices,
} from "../../src/measurement/comparison-question.js"
import { groupedWork, one, planOf, type Row, two, work } from "./comparison-question-fixtures.js"

function answer(record: unknown): ComparisonAnswer {
  const value = answerComparisonQuestion(record)
  if (value.kind === "refused") throw new Error(`${value.code}: ${value.message}`)
  return value
}

/** The result, the reason and the stage in one text, so that a table of examples stays short. */
function brief(record: unknown): string {
  const { result, reason, stage } = answer(record)
  return [result, reason, stage ?? "one stage"].join(" / ")
}

type Change = Readonly<Record<string, unknown>>
const same = (count: number): Row => ["pass", "pass", count]
const worse = (count: number): Row => ["pass", "fail", count]
const better = (count: number): Row => ["fail", "pass", count]
const notRun = { state: "not_run", planned: 30 } as const
const closed = { state: "closed", planned: 30 } as const

describe("outcomes and readings", () => {
  // Improved and worsened cases in the order: blanks_for, blanks_against, strict,
  // strict_without_blanks, recorded_without_blanks. They come from the two tables by hand.
  const none = [0, 0]
  const up = [1, 0]
  const down = [0, 1]
  it.each<[string, string, readonly (readonly number[])[]]>([
    ["pass", "pass", [none, none, none, none, none]],
    ["pass", "fail", [down, down, down, down, down]],
    ["pass", "agent_timeout", [down, down, down, down, down]],
    ["pass", "abstained", [none, down, down, none, none]],
    ["fail", "pass", [up, up, up, up, up]],
    ["fail", "fail", [none, none, none, none, none]],
    ["fail", "agent_budget", [none, none, none, none, none]],
    ["fail", "unplanned_image", [up, none, none, up, up]],
    ["agent_timeout", "pass", [up, up, none, none, up]],
    ["agent_budget", "fail", [none, none, down, down, none]],
    ["agent_build", "agent_answer", [none, none, down, down, none]],
    ["agent_answer", "abstained", [up, none, down, none, none]],
    ["abstained", "pass", [up, none, none, up, up]],
    ["unplanned_image", "fail", [none, down, down, none, none]],
    ["a new reason", "agent_build", [none, down, down, none, none]],
    ["no_record", "no_record", [up, down, down, none, none]],
  ])("counts %s and %s", (baseline, candidate, expected) => {
    const { counts } = answer(one.improvement([[baseline, candidate, 1], same(5)]))
    const readings = counts?.readings
    expect(
      [
        readings?.blanks_for,
        readings?.blanks_against,
        readings?.strict,
        readings?.strict_without_blanks,
        readings?.recorded_without_blanks,
      ].map((change) => [change?.improved, change?.worsened]),
    ).toEqual(expected)
  })

  it("gives the slots of each arm by reason, and counts no repeat after repeat 0", () => {
    const { cases, outcomes } = work([
      ["agent_timeout", "abstained", 2],
      ["fail", "agent_answer", 1],
      ["no_record", "__proto__", 1],
      same(6),
    ])
    const repeats = outcomes.map((slot) => ({ ...slot, repeat: 1, outcome: "fail", run: null }))
    const first = answer(one.improvement({ cases, outcomes }))

    const stopped = { agent_timeout: 0, agent_budget: 0, agent_build: 0, agent_answer: 0 }
    expect(first.counts?.slots).toEqual({
      baseline: { failed: 1, stopped: { ...stopped, agent_timeout: 2 }, blanks: { no_record: 1 } },
      candidate: {
        failed: 0,
        stopped: { ...stopped, agent_answer: 1 },
        blanks: Object.fromEntries([
          ["__proto__", 1],
          ["abstained", 2],
        ]),
      },
    })
    expect(first.counts?.other_repeat_outcomes).toBe(0)
    for (const mixed of [
      [...repeats, ...outcomes],
      [...outcomes, ...repeats],
    ])
      expect(answer(one.improvement({ cases, outcomes: mixed }))).toEqual({
        ...first,
        counts: { ...first.counts, other_repeat_outcomes: repeats.length },
      })
  })
})

describe("the rule for the planned units", () => {
  const threshold = { improvement_threshold: "0.1" }
  // The text gives these four numbers.
  it.each([
    [28, 200, "cases", "worse / decline_confirmed"],
    [27, 200, "cases", "unchanged / decline"],
    [34, 201, "groups", "worse / decline_confirmed"],
    [33, 201, "groups", "unchanged / improvement_not_met"],
  ])("%i of %i worsened cases use the rule for %s", (count, cases, rule, expected) => {
    const record = one.improvement([worse(count), same(cases - count)], threshold)
    expect(answer(record).counts).toMatchObject({ rule, units: cases, planned_cases: cases })
    if (expected.startsWith("worse")) expect(brief(record)).toContain(expected)
    else expect(answer(record).result).toBe("unchanged")
  })

  it("uses the rule for groups for all units if one group has two cases", () => {
    const groups = [[worse(2)], ...Array.from({ length: 28 }, (): Row[] => [worse(1)])]
    const { counts } = answer(one.improvement(groupedWork(groups), { has_groups: true }))
    expect(counts).toMatchObject({ rule: "groups", units: 29, planned_cases: 30 })
  })

  it("uses the rule for cases if each group has one case", () => {
    const groups = Array.from({ length: 30 }, (): Row[] => [worse(1)])
    const { counts } = answer(one.improvement(groupedWork(groups), { has_groups: true }))
    expect(counts).toMatchObject({ rule: "cases", units: 30 })
  })

  it("takes the net change of a group", () => {
    const balanced = Array.from({ length: 60 }, (): Row[] => [better(2), worse(2)])
    const improved = Array.from({ length: 60 }, (): Row[] => [better(3), worse(1)])
    const grouped = { has_groups: true }
    expect(brief(one.improvement(groupedWork(balanced), grouped))).toContain("improvement_not_met")
    expect(brief(one.improvement(groupedWork(improved), grouped))).toContain("improvement_met")
  })
})

describe("question non_regression", () => {
  const calm = { done: [same(30)] } as const
  it.each<[string, unknown, string]>([
    [
      "1: no declaration",
      one.nonRegression([worse(30)], { independence_declared: null }),
      "not_available / independence_not_declared / one stage",
    ],
    [
      "1: no declaration with two stages",
      two.nonRegression({ done: [same(30)], mark: false }, notRun, {
        independence_declared: false,
      }),
      "not_available / independence_not_declared / held_out",
    ],
    // 82 cases with a margin of 0.2: the three examples of the text.
    [
      "2: a decline inside the margin",
      one.nonRegression([worse(10), same(72)]),
      "worse / decline_confirmed / one stage",
    ],
    [
      "5: a blank in the place of a failure",
      one.nonRegression([worse(9), ["pass", "abstained", 1], same(72)]),
      "inconclusive / decline_with_blanks_counted / one stage",
    ],
    [
      "2: 7 of 30 in held_in",
      two.nonRegression({ done: [worse(7), same(23)], mark: false }, calm),
      "worse / decline_confirmed / held_in",
    ],
    [
      "5: 6 and a blank of 30 in held_in",
      two.nonRegression(
        { done: [worse(6), ["pass", "abstained", 1], same(23)], mark: false },
        calm,
      ),
      "inconclusive / decline_with_blanks_counted / held_in",
    ],
    [
      "2: a decline of held_out before a closed held_in",
      two.nonRegression(closed, { done: [worse(30)] }),
      "worse / decline_confirmed / held_out",
    ],
    [
      "2: held_in first",
      two.nonRegression({ done: [worse(30)], mark: false }, { done: [worse(30)] }),
      "worse / decline_confirmed / held_in",
    ],
    [
      "2: a decline of held_out before a hidden decline of held_in",
      two.nonRegression(
        { done: [worse(6), ["pass", "abstained", 1], same(23)], mark: false },
        { done: [worse(30)] },
      ),
      "worse / decline_confirmed / held_out",
    ],
    [
      "3: a closed held_out before held_in that did not run",
      two.nonRegression(notRun, closed),
      "not_available / stage_not_evaluated / held_out",
    ],
    [
      "3: held_in did not run",
      two.nonRegression(notRun, calm),
      "not_available / stage_not_evaluated / held_in",
    ],
    [
      "3: the two stages are closed",
      two.nonRegression(closed, closed),
      "not_available / stage_not_evaluated / held_in",
    ],
    [
      "4: a refused blank",
      one.nonRegression([["pass", "abstained", 1], same(29)], { missing_outcomes: "refuse" }),
      "not_available / missing_outcome_refused / one stage",
    ],
    [
      "2: a decline before a refused blank",
      one.nonRegression([["pass", "abstained", 1], worse(29)], { missing_outcomes: "refuse" }),
      "worse / decline_confirmed / one stage",
    ],
    [
      "3: a closed held_out before a refused blank of held_in",
      two.nonRegression({ done: [["pass", "abstained", 1], same(29)], mark: false }, closed, {
        missing_outcomes: "refuse",
      }),
      "not_available / stage_not_evaluated / held_out",
    ],
    [
      "4: a refused blank before a hidden decline",
      one.nonRegression([["pass", "abstained", 7], same(23)], { missing_outcomes: "refuse" }),
      "not_available / missing_outcome_refused / one stage",
    ],
    [
      "7: another claim of held_in before held_out that did not run",
      two.nonRegression({ done: [same(30)], claims: false, mark: false }, notRun),
      "not_available / held_in_screen_not_passed / held_in",
    ],
    [
      "6: stopped baselines",
      one.nonRegression([["agent_timeout", "fail", 7], same(23)]),
      "inconclusive / decline_with_stopped_baseline_as_pass / one stage",
    ],
    [
      // Only the stops and the blanks together make 10 worsened cases. 5 of 82 are no decline.
      "6: stopped baselines and blanks together",
      one.nonRegression([["agent_timeout", "fail", 5], ["pass", "infra", 5], same(72)]),
      "inconclusive / decline_with_stopped_baseline_as_pass / one stage",
    ],
    [
      "6: held_in only",
      two.nonRegression({ done: [["agent_timeout", "fail", 7], same(23)], mark: false }, calm),
      "inconclusive / decline_with_stopped_baseline_as_pass / held_in",
    ],
    [
      "7: another claim of held_in",
      two.nonRegression({ done: [same(30)], claims: false, mark: false }, calm),
      "not_available / held_in_screen_not_passed / held_in",
    ],
    [
      "8: held_out did not run",
      two.nonRegression(calm, notRun),
      "not_available / stage_not_evaluated / held_out",
    ],
    ["9: no case changes", two.nonRegression(calm, calm), "not_worse / margin_met / held_out"],
    [
      "9: a small loss in held_in",
      two.nonRegression({ done: [worse(3), same(27)] }, calm),
      "not_worse / margin_met / held_out",
    ],
    [
      "10: a small loss in held_out",
      two.nonRegression(calm, { done: [worse(4), same(26)] }),
      "inconclusive / margin_not_met / held_out",
    ],
    [
      "10: a margin of 0 needs an improvement",
      one.nonRegression([same(200)], { margin: "0" }),
      "inconclusive / margin_not_met / one stage",
    ],
    [
      "9: a margin of 0 with an improvement",
      one.nonRegression([better(5), same(25)], { margin: "0" }),
      "not_worse / margin_met / one stage",
    ],
  ])("line %s", (_name, record, expected) => {
    expect(brief(record)).toBe(expected)
  })

  it("gives the numbers of the stage of the result, and of the other stage", () => {
    const decided = answer(two.nonRegression({ done: [worse(30)], mark: false }, calm))
    expect([decided.counts?.stage, decided.other_stage_counts?.stage]).toEqual([
      "held_in",
      "held_out",
    ])
    const paused = answer(two.nonRegression(calm, notRun))
    expect([paused.counts, paused.other_stage_counts?.stage]).toEqual([null, "held_in"])
  })
})

describe("question improvement", () => {
  const good = { done: [better(20), same(10)] } as const
  const calm = { done: [same(30)] } as const
  const bad = { done: [worse(30)] } as const
  const stops = { done: [["agent_timeout", "pass", 20], same(10)] as Row[] }
  it.each<[string, unknown, string]>([
    [
      "1: no declaration",
      two.improvement({ ...good, mark: false }, good, { independence_declared: null }),
      "not_available / independence_not_declared / held_in",
    ],
    [
      "1: no declaration before a decline",
      one.improvement([worse(30)], { independence_declared: false }),
      "not_available / independence_not_declared / one stage",
    ],
    [
      "3: a closed held_out before a refused blank of held_in",
      two.improvement({ done: [["pass", "abstained", 1], same(29)] }, closed, {
        missing_outcomes: "refuse",
      }),
      "not_available / stage_not_evaluated / held_out",
    ],
    [
      "9: stops that hide a decline before too few pairs",
      two.improvement(
        good,
        { done: [["agent_budget", "fail", 7], same(23)] },
        { minimum_pairs: 31 },
      ),
      "unchanged / decline_with_stopped_baseline_as_pass / held_out",
    ],
    [
      "10: too few pairs before the screen",
      two.improvement({ ...good, claims: false, mark: false }, good, { minimum_pairs: 31 }),
      "unchanged / minimum_pairs_not_met / held_in",
    ],
    ["2: held_out", two.improvement(good, bad), "worse / decline_confirmed / held_out"],
    ["2: held_in", two.improvement(bad, notRun), "worse / decline_confirmed / held_in"],
    [
      "3: held_out is closed",
      two.improvement(good, closed),
      "not_available / stage_not_evaluated / held_out",
    ],
    [
      "3: held_in did not run",
      two.improvement(notRun, good),
      "not_available / stage_not_evaluated / held_in",
    ],
    [
      "3: held_out did not run after the screen",
      two.improvement(good, notRun),
      "not_available / stage_not_evaluated / held_out",
    ],
    [
      "4: a refused blank in held_out",
      two.improvement(
        good,
        { done: [better(29), ["abstained", "pass", 1]] },
        { missing_outcomes: "refuse" },
      ),
      "not_available / missing_outcome_refused / held_out",
    ],
    [
      "5: improved",
      two.improvement(good, { done: [better(1), same(29)] }),
      "better / improvement_met / held_in",
    ],
    ["6: with stops", two.improvement(stops, good), "better / improvement_met / held_in"],
    [
      "7: with stops and an unknown order",
      two.improvement(stops, good, { mixed_order_kept: null }),
      "not_available / stopped_baseline_without_mixed_order / held_in",
    ],
    [
      "7: only held_out needs stops and the order was not kept",
      two.improvement(
        good,
        { done: [["agent_timeout", "pass", 1], same(29)] },
        {
          mixed_order_kept: false,
        },
      ),
      "not_available / stopped_baseline_without_mixed_order / held_out",
    ],
    [
      "5: the order has no effect without stops",
      two.improvement(good, good, { mixed_order_kept: false }),
      "better / improvement_met / held_in",
    ],
    [
      "8: a hidden decline in held_out",
      two.improvement(good, { done: [worse(6), ["pass", "abstained", 1], same(23)] }),
      "unchanged / decline_with_blanks_counted / held_out",
    ],
    [
      "9: stops hide a decline",
      two.improvement(good, { done: [["agent_budget", "fail", 7], same(23)] }),
      "unchanged / decline_with_stopped_baseline_as_pass / held_out",
    ],
    [
      "10: too few complete pairs",
      two.improvement(good, good, { minimum_pairs: 31 }),
      "unchanged / minimum_pairs_not_met / held_in",
    ],
    [
      "11: the screen did not pass, and held_out did not run",
      two.improvement({ ...good, claims: false, mark: false }, notRun),
      "unchanged / held_in_screen_not_passed / held_in",
    ],
    [
      "12: held_out is even",
      two.improvement(good, calm),
      "unchanged / last_stage_not_positive / held_out",
    ],
    ["13: no change", two.improvement(calm, calm), "unchanged / improvement_not_met / held_in"],
    [
      "13: held_out did not run after a failed screen",
      two.improvement({ ...calm, mark: false }, notRun, {
        screen_requires: ["target_improvement"],
      }),
      "unchanged / improvement_not_met / held_in",
    ],
    [
      "5: one stage",
      one.improvement([better(20), same(10)]),
      "better / improvement_met / one stage",
    ],
    // 30 cases with a threshold of 0.1: the numbers of the text for a decline.
    [
      "2: 8 of 30 at 0.1",
      one.improvement([worse(8), same(22)], { improvement_threshold: "0.1" }),
      "worse / decline_confirmed / one stage",
    ],
    [
      "13: 7 of 30 at 0.1",
      one.improvement([worse(7), same(23)], { improvement_threshold: "0.1" }),
      "unchanged / improvement_not_met / one stage",
    ],
    [
      "8: 7 and a blank of 30 at 0.1",
      one.improvement([worse(7), ["pass", "abstained", 1], same(22)], {
        improvement_threshold: "0.1",
      }),
      "unchanged / decline_with_blanks_counted / one stage",
    ],
  ])("line %s", (_name, record, expected) => {
    expect(brief(record)).toBe(expected)
  })
})

describe("the screen of held_in", () => {
  const good = [better(20), same(10)]
  const blanks: readonly Row[] = [better(20), same(7), ["fail", "abstained", 3]]
  const stops: readonly Row[] = [["agent_timeout", "pass", 10], same(20)]
  const blankGains: readonly Row[] = [["fail", "infra", 10], same(20)]
  const complete = { screen_requires: ["data_completeness"] }
  const target = { screen_requires: ["target_improvement"] }

  it("passes the target with stopped baselines and confirms improvement in held_out", () => {
    const heldIn: readonly Row[] = [["agent_timeout", "pass", 20], same(10)]
    const heldOut = [better(3), same(27)]
    expect(answer(two.improvement({ done: heldIn }, { done: heldOut }, target))).toMatchObject({
      result: "better",
      reason: "improvement_met",
      screen_passed: true,
      screen_claims: [{ claim: "target_improvement", stage: "held_in", passed: true }],
    })
  })

  it.each<[string, boolean, Parameters<typeof two.improvement>]>([
    ["no claim", true, [{ done: [same(30)] }, notRun]],
    ["another claim did not pass", false, [{ done: good, claims: false }, notRun]],
    ["no declaration", false, [{ done: good }, notRun, { independence_declared: false }]],
    ["the target is met", true, [{ done: good }, notRun, target]],
    ["the target is not met", false, [{ done: [same(30)] }, notRun, target]],
    [
      "the target without enough pairs",
      false,
      [{ done: blanks }, notRun, { ...target, minimum_pairs: 28 }],
    ],
    [
      "the target with enough pairs",
      true,
      [{ done: blanks }, notRun, { ...target, minimum_pairs: 27 }],
    ],
    // `blanks_against` counts a stopped baseline as a failure, and a blank against the candidate.
    ["the target with stopped baselines", true, [{ done: stops }, notRun, target]],
    ["the target with blanks", false, [{ done: blankGains }, notRun, target]],
    [
      "the target with too few gains and blank candidates",
      false,
      [{ done: [better(2), ["fail", "abstained", 18], same(10)] }, notRun, target],
    ],
    // 41 / 160 is 0.25625.
    [
      "a share at a rate with five digits",
      true,
      [
        { done: [same(119), ["fail", "abstained", 41]] },
        notRun,
        { ...complete, maximum_case_drop_rate: "0.25625" },
      ],
    ],
    // 3 of 30 is not above 0.1, and 3 / 30 has a rounding error in binary numbers.
    [
      "a share at the rate",
      true,
      [{ done: blanks }, notRun, { ...complete, maximum_case_drop_rate: "0.1" }],
    ],
    [
      "a share above the rate",
      false,
      [{ done: blanks }, notRun, { ...complete, maximum_case_drop_rate: "0.099999" }],
    ],
  ])("%s: %s", (_name, passed, [heldIn, heldOut, change]) => {
    const record = (mark: boolean) => two.improvement({ ...heldIn, mark } as never, heldOut, change)
    const { screen_passed, screen_claims } = answer(record(passed))
    expect(screen_passed).toBe(passed)
    const required = (change?.["screen_requires"] ?? []) as readonly string[]
    expect(screen_claims).toEqual(required.map((claim) => ({ claim, stage: "held_in", passed })))
    expect(answerComparisonQuestion(record(!passed))).toMatchObject({
      code: "SCREEN_DOES_NOT_AGREE",
    })
  })

  it.each<[string, readonly Row[], string]>([
    ["stopped baselines", stops, "unchanged / last_stage_not_positive / held_out"],
    ["blanks", blankGains, "unchanged / improvement_not_met / held_in"],
  ])("does not require the target, and held_in has %s", (_name, done, expected) => {
    expect(brief(two.improvement({ done }, { done: [same(30)] }))).toBe(expected)
  })

  it.each([
    ["independence is not declared", null, true],
    ["another claim failed", true, false],
  ] as const)("reports a passing target even when %s", (_name, independence_declared, claims) => {
    const record = two.improvement({ done: good, claims, mark: false }, notRun, {
      ...target,
      independence_declared,
    })
    expect(answer(record)).toMatchObject({
      screen_passed: false,
      screen_claims: [{ claim: "target_improvement", stage: "held_in", passed: true }],
    })
  })

  it("shows which claim did not pass", () => {
    const change = {
      screen_requires: ["target_improvement", "data_completeness"],
      maximum_case_drop_rate: "0",
    }
    expect(answer(two.improvement({ done: blanks, mark: false }, notRun, change))).toMatchObject({
      screen_passed: false,
      screen_claims: [
        { claim: "target_improvement", stage: "held_in", passed: true },
        { claim: "data_completeness", stage: "held_in", passed: false },
      ],
    })
    expect(answer(two.improvement(notRun, { done: good }, change)).screen_claims).toBeNull()
    expect(answer(one.improvement(good)).screen_claims).toBeNull()
    expect(answer(two.nonRegression({ done: good }, notRun)).screen_claims).toEqual([])
  })

  it("does not pass for non_regression without a declaration", () => {
    const record = (mark: boolean) =>
      two.nonRegression({ done: [same(30)], mark }, notRun, { independence_declared: null })
    expect(answer(record(false)).screen_passed).toBe(false)
    expect(answerComparisonQuestion(record(true))).toMatchObject({ code: "SCREEN_DOES_NOT_AGREE" })
  })

  it("has no value if held_in was not evaluated or if there is one stage", () => {
    expect(answer(two.nonRegression(notRun, notRun)).screen_passed).toBeNull()
    expect(answer(one.nonRegression([same(30)])).screen_passed).toBeNull()
  })
})

describe("notices", () => {
  const passed = work([same(30)])
  const withLaterFailure = {
    cases: passed.cases,
    outcomes: [
      ...passed.outcomes,
      ...passed.outcomes.slice(0, 1).map((slot) => ({ ...slot, repeat: 1, outcome: "fail" })),
    ],
  }
  const goppi = (rows: readonly Row[], change = {}) =>
    two.nonRegression({ done: [same(30)] }, { done: rows }, change)
  it.each<[string, unknown, readonly string[]]>([
    [
      "better with stops",
      two.improvement({ done: [["agent_timeout", "pass", 20], same(10)] }, { done: [better(30)] }),
      ["depends_on_stopped_baseline"],
    ],
    ["better without stops", two.improvement({ done: [better(30)] }, { done: [better(30)] }), []],
    [
      "blocked by stops",
      goppi([["agent_timeout", "fail", 5], same(25)]),
      ["blocked_by_stopped_baseline"],
    ],
    ["blocked by blanks", goppi([["pass", "abstained", 5], same(25)]), ["blocked_by_blanks"]],
    [
      "removing the blanks cannot fix another failed claim",
      two.nonRegression(
        { done: [same(30)], claims: false, mark: false },
        { done: [["pass", "abstained", 7], same(23)] },
      ),
      [],
    ],
    [
      "blocked by each of the two",
      goppi([["agent_timeout", "fail", 1], ["pass", "abstained", 1], same(28)]),
      ["blocked_by_stopped_baseline", "blocked_by_blanks"],
    ],
    [
      "blocked by the two together",
      goppi([["agent_timeout", "fail", 5], ["pass", "abstained", 5], same(20)]),
      ["blocked_by_stopped_baseline_and_blanks"],
    ],
    [
      "blocked by stops of held_in only",
      two.nonRegression(
        { done: [["agent_timeout", "fail", 7], same(23)], mark: false },
        { done: [same(30)] },
      ),
      ["blocked_by_stopped_baseline"],
    ],
    ["a loss that nothing explains", goppi([worse(5), same(25)]), []],
    ["a weak baseline", goppi([["fail", "fail", 30]]), ["weak_baseline"]],
    [
      // With the blanks as passes, the 3 recorded improvements would seem to be sufficient.
      "an improvement that needs the stops, with blanks that could be improvements",
      one.improvement([
        ["fail", "pass", 3],
        ["agent_timeout", "pass", 10],
        ["fail", "abstained", 10],
        same(7),
      ]),
      ["depends_on_stopped_baseline", "failure_without_reason"],
    ],
    [
      "a weak baseline, and a blank is refused",
      one.nonRegression([["fail", "fail", 30]], { missing_outcomes: "refuse" }),
      ["weak_baseline", "failure_without_reason"],
    ],
    ["a baseline that is not weak", goppi([same(5), ["fail", "fail", 25]]), []],
    [
      "a plain failure of an external test",
      one.nonRegression([["fail", "fail", 1], same(29)]),
      ["failure_without_reason"],
    ],
    ["a plain failure of a later repeat only", one.nonRegression(withLaterFailure), []],
    ["no plain failure", one.nonRegression([["agent_timeout", "pass", 1], same(29)]), []],
    [
      "an order that is not known",
      goppi([same(30)], { mixed_order_kept: null }),
      ["order_not_kept"],
    ],
    [
      "the order of the table",
      one.nonRegression([["fail", "fail", 30]], { mixed_order_kept: false, source: "eosa" }),
      ["weak_baseline", "failure_without_reason", "order_not_kept"],
    ],
  ])("%s", (_name, record, notices) => {
    expect(answer(record).notices).toEqual(notices)
  })
})

describe("notices at the lock", () => {
  const plan = (cases: number, margin = "0.2") =>
    two.nonRegression(notRun, { state: "not_run", planned: cases }, { margin })
  it.each([
    // The text: with a margin of 0.2, this is the condition for 14 single cases or fewer.
    [14, "0.2", ["not_worse_not_reachable"]],
    [15, "0.2", []],
    // The text of the calculation: with a threshold of -0.05, 63 cases are sufficient and 62 are not.
    [62, "0.05", ["not_worse_not_reachable"]],
    [63, "0.05", []],
    [200, "0", ["not_worse_not_reachable"]],
  ])("%i cases with a margin of %s", (cases, margin, notices) => {
    expect(comparisonPlanNotices(planOf(plan(cases, margin)))).toEqual({
      kind: "planned",
      notices,
    })
  })

  // The limit for no change in 10 equal groups is 1 - 0.0247^(1/10) = 0.31, and in 20 groups 0.17.
  it.each([
    [10, ["not_worse_not_reachable"]],
    [20, []],
  ])("%i groups of two cases", (count, notices) => {
    const { cases } = groupedWork(Array.from({ length: count }, () => [same(2)]))
    const others = cases.map((planned) => ({ ...planned, case: `other-${planned.case}` }))
    const record = two.nonRegression(notRun, notRun, { has_groups: true })
    const stages = {
      held_in: { cases: others, required_claims: [] },
      held_out: { cases, required_claims: [] },
    }
    expect(comparisonPlanNotices({ ...planOf(record), stages })).toEqual({
      kind: "planned",
      notices,
    })
  })

  it("has none for improvement, and gives the same refusals", () => {
    expect(comparisonPlanNotices(planOf(two.improvement(notRun, notRun)))).toMatchObject({
      notices: [],
    })
    expect(comparisonPlanNotices(planOf(plan(4)))).toMatchObject({
      code: "DECLINE_NOT_REACHABLE",
    })
  })
})

describe("numbers of cases that are enough", () => {
  // One row for each arm of 1 repeat: 10,000 rows with 3 cases in the other stage.
  const largest = 4994
  const planned = (cases: number) => ({ state: "not_run", planned: cases }) as const
  const from = (...numbers: number[]) => numbers.map((number) => ({ from: number, to: null }))
  const withGap = (small: number, large: number) => [{ from: small, to: 200 }, ...from(large)]
  // Each case improves.
  const improvement = (cases: number, change: Change) =>
    two.improvement({ done: [better(cases)] }, { done: [better(1)] }, change)
  const improvementPlan = (cases: number, change: Change) =>
    planOf(two.improvement(planned(cases), planned(3), change))
  // No case changes.
  const nonRegression = (cases: number, change: Change) =>
    two.nonRegression({ done: [same(3)] }, { done: [same(cases)] }, change)
  const nonRegressionPlan = (cases: number, change: Change) =>
    planOf(two.nonRegression(planned(3), planned(cases), change))

  /** The numbers must agree with the answers to records, and not only with the calculation. */
  function expectAnswers(
    enough: ReturnType<typeof comparisonCasesNeeded>["enough"],
    record: (cases: number) => unknown,
    wanted: ComparisonAnswer["result"],
    other: ComparisonAnswer["result"],
  ) {
    for (const range of enough ?? []) {
      expect(answer(record(range.from)).result).toBe(wanted)
      expect(answer(record(range.from - 1)).result).toBe(other)
      if (range.to === null) continue
      expect(answer(record(range.to)).result).toBe(wanted)
      expect(answer(record(range.to + 1)).result).toBe(other)
    }
  }

  it.each([
    [3, { improvement_threshold: "0" }, from(5)],
    [3, { improvement_threshold: "0.05" }, from(5)],
    [4, { improvement_threshold: "0.05" }, from(5)],
    [3, { improvement_threshold: "0.1" }, from(6)],
    [3, { improvement_threshold: "0.5" }, from(11)],
    [3, { improvement_threshold: "0.95" }, from(119)],
    // The rule for groups needs more cases. So 201 to 244 cases are not enough.
    [3, { improvement_threshold: "0.97" }, withGap(199, 245)],
    [201, { improvement_threshold: "0.97" }, withGap(199, 245)],
    [3, { improvement_threshold: "0.98" }, from(369)],
    [3, { error_per_direction: "0.01" }, from(8)],
    [3, { minimum_pairs: 12 }, from(12)],
    [3, { minimum_pairs: 250 }, from(250)],
  ])("%i held_in cases for improvement with %j", (cases, change, enough) => {
    const needed = comparisonCasesNeeded(improvementPlan(cases, change), largest)
    expect(needed).toEqual({ stage: "held_in", cases, enough })
    expect(answer(improvement(cases, change)).result).toBe("unchanged")
    expectAnswers(needed.enough, (count) => improvement(count, change), "better", "unchanged")
  })

  it.each([
    [14, "0.2", from(15)],
    [10, "0.05", from(63)],
    [100, "0.016", withGap(196, 230)],
    [201, "0.016", withGap(196, 230)],
    [100, "0.015", from(245)],
    [100, "0.005", from(739)],
  ])("%i held_out cases for non_regression with a margin of %s", (cases, margin, enough) => {
    const change = { margin }
    const needed = comparisonCasesNeeded(nonRegressionPlan(cases, change), largest)
    expect(needed).toEqual({ stage: "held_out", cases, enough })
    expect(comparisonPlanNotices(nonRegressionPlan(cases, change))).toMatchObject({
      notices: ["not_worse_not_reachable"],
    })
    expect(answer(nonRegression(cases, change)).result).toBe("inconclusive")
    const record = (count: number) => nonRegression(count, change)
    expectAnswers(needed.enough, record, "not_worse", "inconclusive")
  })

  it("has no numbers for a plan with enough cases", () => {
    expect(comparisonCasesNeeded(improvementPlan(5, {}), largest).enough).toBeNull()
    expect(comparisonCasesNeeded(nonRegressionPlan(15, {}), largest).enough).toBeNull()
    expect(comparisonCasesNeeded(nonRegressionPlan(230, { margin: "0.016" }), 230)).toEqual({
      stage: "held_out",
      cases: 230,
      enough: null,
    })
  })

  it.each([
    [4994, "0", []],
    [4994, "0.0001", []],
    [738, "0.005", []],
    [739, "0.005", from(739)],
    [229, "0.016", [{ from: 196, to: 200 }]],
    [200, "0.016", from(196)],
    [195, "0.016", []],
  ])("up to %i cases with a margin of %s", (limit, margin, enough) => {
    expect(comparisonCasesNeeded(nonRegressionPlan(10, { margin }), limit).enough).toEqual(enough)
  })

  it("refuses the same plans as the lock", () => {
    expect(() => comparisonCasesNeeded(nonRegressionPlan(4, {}), largest)).toThrow(
      "DECLINE_NOT_REACHABLE",
    )
  })
})

describe("conclusion", () => {
  const results = ["better", "not_worse", "worse", "unchanged", "inconclusive", "not_available"]
  const accepted = { improvement: "better", non_regression: "not_worse" }
  const conclude = (question: string, result: string, claims: unknown, check: unknown) =>
    comparisonConclusion(
      { question, result, other_claims_passed: claims } as never,
      check as "passed",
    )
  const good = { held_in: true, held_out: true }

  it.each(Object.entries(accepted))("gives the first reason for %s", (question, wanted) => {
    for (const result of results) {
      for (const claims of [good, { ...good, held_in: false }, { ...good, held_out: false }]) {
        for (const check of ["failed", null])
          expect(conclude(question, result, claims, check).reason).toBe("check_failed")
        const reason =
          result !== wanted
            ? "result_not_accepted"
            : claims === good
              ? null
              : "required_condition_not_met"
        expect(conclude(question, result, claims, "passed")).toEqual({
          conclusion: reason === null ? "needs_human_review" : "refused",
          reason,
        })
      }
    }
  })

  it("gives no conclusion and no reason for a test that goppi did not run", () => {
    const decided = answer(one.nonRegression([same(30)]))
    expect(decided.result).toBe("not_worse")
    for (const check of ["passed", "failed", null] as const)
      expect(comparisonConclusion(decided, check)).toEqual({
        conclusion: "not_given",
        reason: null,
      })
  })

  it("asks a person about a good record", () => {
    const decided = answer(two.nonRegression({ done: [same(30)] }, { done: [same(30)] }))
    expect(decided).toMatchObject({ result: "not_worse", other_claims_passed: good })
    expect(comparisonConclusion(decided, "passed").conclusion).toBe("needs_human_review")
  })

  it("has no claims for a stage that was not evaluated, or for one stage", () => {
    expect(answer(two.nonRegression({ done: [same(30)] }, notRun)).other_claims_passed).toEqual({
      held_in: true,
      held_out: null,
    })
    expect(answer(one.nonRegression([same(30)])).other_claims_passed).toBeNull()
  })

  it("keeps the result and refuses the conclusion after a failed claim of held_out", () => {
    const passed = answer(two.improvement({ done: [better(30)] }, { done: [better(30)] }))
    const failed = answer(
      two.improvement({ done: [better(30)] }, { done: [better(30)], claims: false }),
    )
    expect(failed).toEqual({ ...passed, other_claims_passed: { held_in: true, held_out: false } })
    expect(comparisonConclusion(failed, "passed").reason).toBe("required_condition_not_met")
  })
})
