import { describe, expect, it } from "vitest"

import {
  answerComparisonQuestion,
  comparisonPlanNotices,
} from "../../src/measurement/comparison-question.js"
import { groupedWork, one, planOf, type Row, two, work } from "./comparison-question-fixtures.js"

type Loose = Record<string, unknown> & { readonly stages?: unknown }
const same: readonly Row[] = [["pass", "pass", 30]]
const twentyGroups = Array.from({ length: 20 }, (): Row[] => [["pass", "pass", 2]])
const done = { done: same }
const notRun = { state: "not_run", planned: 30 } as const

const regression = two.nonRegression(done, done) as Loose
const improvement = two.improvement(done, done) as Loose
const external = one.nonRegression(same) as Loose

function without(record: Loose, field: string): Loose {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== field))
}
function withStage(record: Loose, name: "held_in" | "held_out", change: Loose): Loose {
  const stages = record.stages as Record<string, Loose>
  return { ...record, stages: { ...stages, [name]: { ...stages[name], ...change } } }
}
/** A record from JSON can have this name as a usual field. */
function withUnusualStage(record: Loose): unknown {
  const text = JSON.stringify({ ...record, stages: { ...(record.stages as Loose), unusual: 1 } })
  return JSON.parse(text.replace('"unusual"', '"__proto__"'))
}
function code(record: unknown): string | null {
  const value = answerComparisonQuestion(record)
  return value.kind === "refused" ? value.code : null
}
// A policy of eosa has `harm_margin` and no question.
const policy: Loose = {
  ...without(without(without(external, "question"), "margin"), "improvement_threshold"),
  source: "eosa",
  harm_margin: "0.1",
  one_means_of_input: "pass",
}
const noClaims = { held_in: [], held_out: [] }
const slot = { case: "case-0", arm: "baseline", repeat: 0, outcome: "pass", run: "run-1" }
const heldOut = work(same)
// At the top of a goppi record without stages, nobody asks if a field is absent or not permitted.
const unplaced: readonly (readonly [string, Loose])[] = [
  ["no cases", {}],
  ["no planned case", { cases: [], outcomes: [slot] }],
  ["a group without groups", { cases: [{ case: "a", group: "g" }] }],
  ["empty entries", { cases: [{}], outcomes: [{}] }],
  ["an absent run", { cases: heldOut.cases, outcomes: [without(slot, "run")] }],
  ["a run without a character", { cases: heldOut.cases, outcomes: [{ ...slot, run: "" }] }],
  ["an unknown run", { cases: heldOut.cases, outcomes: [{ ...slot, run: null }] }],
  ["a negative repeat", { outcomes: [{ ...slot, repeat: -1 }] }],
  ["a fractional repeat", { outcomes: [{ ...slot, repeat: 1.5 }] }],
  ["an unknown arm", { outcomes: [{ ...slot, arm: "x" }] }],
]

describe("the refusal table", () => {
  it.each<[string, string, unknown]>([
    ["OUTCOME_MEANING_REQUIRED", "absent", without(regression, "one_means")],
    ["OUTCOME_MEANING_REQUIRED", "another value", { ...regression, one_means: "good" }],
    ["OUTCOME_MEANING_REQUIRED", "the input", { ...regression, one_means_of_input: "good" }],
    ["OUTCOME_MEANING_REQUIRED", "no input value", without(policy, "one_means_of_input")],
    ["OUTCOME_MEANING_MISMATCH", "the input", { ...regression, one_means_of_input: "bad_event" }],
    ["OUTCOME_MEANING_MISMATCH", "pass with 1", { ...policy, violation_value: 1 }],
    ["OUTCOME_MEANING_MISMATCH", "another number", { ...policy, violation_value: 2 }],
    ["OUTCOME_MEANING_MISMATCH", "negative value", { ...policy, violation_value: -1 }],
    [
      "OUTCOME_MEANING_MISMATCH",
      "lowest safe integer",
      { ...policy, violation_value: -9_007_199_254_740_991 },
    ],
    [
      "OUTCOME_MEANING_MISMATCH",
      "bad_event with 0",
      { ...policy, one_means: "bad_event", one_means_of_input: "bad_event", violation_value: 0 },
    ],
    [
      "COMPARISON_NEEDS_PASS_OUTCOMES",
      "harm_margin",
      { ...policy, one_means: "bad_event", one_means_of_input: "bad_event", violation_value: 1 },
    ],
    ["DECIMAL_TEXT", "harm_margin", { ...policy, harm_margin: "0.10" }],
    ["ERROR_INVALID", "harm_margin", { ...policy, error_per_direction: "0.01" }],
    ["MARGIN_TOO_LARGE", "harm_margin", { ...policy, harm_margin: "0.21" }],
    ["MISSING_OUTCOMES_INVALID", "harm_margin", without(policy, "missing_outcomes")],
    ["MINIMUM_PAIRS_INVALID", "harm_margin", { ...policy, minimum_pairs: 1 }],
    ["HARM_MARGIN_ONLY_IN_EOSA", "the largest margin", { ...policy, harm_margin: "0.2" }],
    ["HARM_MARGIN_ONLY_IN_EOSA", "a good policy", { ...policy, violation_value: 0 }],
    [
      "STAGES_REQUIRED",
      "cases without stages, also with a name two times",
      {
        ...without(regression, "stages"),
        cases: [{ case: "a" }, { case: "a", group: "g" }],
        outcomes: [],
      },
    ],
    ...unplaced.map(([name, cases]): [string, string, unknown] => [
      "STAGES_REQUIRED",
      `no stages, and ${name}`,
      { ...without(regression, "stages"), ...cases },
    ]),
    ["COMPARISON_NEEDS_PASS_OUTCOMES", "a question", { ...regression, one_means: "bad_event" }],
    ["HARM_MARGIN_WITH_QUESTION", "the two fields", { ...regression, harm_margin: "0.1" }],
    ["QUESTION_REQUIRED", "absent", without(regression, "question")],
    ["QUESTION_REQUIRED", "another value", { ...regression, question: "same" }],
    ["CONTROL_ARM_NOT_ALLOWED", "a third arm", { ...regression, third_arm: true }],
    ["DECIMAL_TEXT", "a zero at the end", { ...regression, margin: "0.10" }],
    ["DECIMAL_TEXT", "0.0", { ...regression, margin: "0.0" }],
    ["DECIMAL_TEXT", "-0", { ...regression, margin: "-0" }],
    ["DECIMAL_TEXT", "a minus sign", { ...regression, margin: "-0.1" }],
    ["DECIMAL_TEXT", "a line end", { ...regression, margin: "0.1\n" }],
    ["DECIMAL_TEXT", "seven digits", { ...improvement, improvement_threshold: "0.1234567" }],
    ["DECIMAL_TEXT", "the error", { ...improvement, error_per_direction: "5e-2" }],
    [
      "DECIMAL_TEXT",
      "the rate",
      { ...improvement, screen_requires: ["data_completeness"], maximum_case_drop_rate: ".1" },
    ],
    ["ERROR_INVALID", "absent", without(regression, "error_per_direction")],
    ["ERROR_INVALID", "a smaller error", { ...regression, error_per_direction: "0.025" }],
    ["ERROR_INVALID", "zero", { ...improvement, error_per_direction: "0" }],
    ["ERROR_INVALID", "above 0.05", { ...improvement, error_per_direction: "0.050001" }],
    ["IMPROVEMENT_THRESHOLD_INVALID", "absent", without(regression, "improvement_threshold")],
    [
      "IMPROVEMENT_THRESHOLD_INVALID",
      "above 0.05",
      { ...regression, improvement_threshold: "0.050001" },
    ],
    ["IMPROVEMENT_THRESHOLD_INVALID", "1", { ...improvement, improvement_threshold: "1" }],
    ["MARGIN_REQUIRED", "absent", without(regression, "margin")],
    ["MARGIN_NOT_ALLOWED", "there", { ...improvement, margin: "0.1" }],
    ["MARGIN_TOO_LARGE", "above 0.2", { ...regression, margin: "0.200001" }],
    ["MISSING_OUTCOMES_INVALID", "absent", without(regression, "missing_outcomes")],
    ["MISSING_OUTCOMES_INVALID", "another value", { ...regression, missing_outcomes: "ignore" }],
    ["MINIMUM_PAIRS_INVALID", "for non_regression", { ...regression, minimum_pairs: 1 }],
    ["MINIMUM_PAIRS_INVALID", "absent", without(improvement, "minimum_pairs")],
    ["MINIMUM_PAIRS_INVALID", "0", { ...improvement, minimum_pairs: 0 }],
    ["MINIMUM_PAIRS_INVALID", "-1", { ...improvement, minimum_pairs: -1 }],
    ["MINIMUM_PAIRS_INVALID", "1.5", { ...improvement, minimum_pairs: 1.5 }],
    ["STAGES_REQUIRED", "absent", without(regression, "stages")],
    ["STAGES_REQUIRED", "one stage", { ...regression, stages: {} }],
    [
      "STAGES_REQUIRED",
      "a third stage",
      { ...regression, stages: { ...(regression.stages as Loose), same_batch: {} } },
    ],
    [
      "STAGES_NOT_ALLOWED",
      "external",
      { ...without(without(external, "cases"), "outcomes"), stages: regression.stages },
    ],
    ["SCREEN_CLAIM_NOT_ALLOWED", "another claim", { ...improvement, screen_requires: ["cost"] }],
    [
      "SCREEN_CLAIM_NOT_ALLOWED",
      "for non_regression",
      { ...regression, screen_requires: ["target_improvement"] },
    ],
    [
      "CASE_DROP_RATE_INVALID",
      "absent",
      { ...improvement, screen_requires: ["data_completeness"] },
    ],
    [
      "CASE_DROP_RATE_INVALID",
      "1",
      { ...improvement, screen_requires: ["data_completeness"], maximum_case_drop_rate: "1" },
    ],
    [
      "OUTCOMES_WITHOUT_EVALUATION",
      "not_run",
      withStage(two.nonRegression(done, notRun) as Loose, "held_out", {
        outcomes: heldOut.outcomes,
      }),
    ],
    ["GROUP_REQUIRED", "no group", { ...regression, has_groups: true }],
    [
      "GROUP_REQUIRED",
      "one case of a stage that did not run",
      {
        ...external,
        has_groups: true,
        cases: heldOut.cases.map((planned, index) =>
          index === 0 ? planned : { ...planned, group: "g" },
        ),
      },
    ],
    [
      "CASE_IN_TWO_STAGES",
      "one case of a stage that did not run",
      withStage(two.nonRegression(done, notRun) as Loose, "held_in", {
        cases: [...heldOut.cases.slice(0, 1), { case: "another" }],
        outcomes: [],
      }),
    ],
    [
      "CASE_NOT_PLANNED",
      "another case",
      withStage(regression, "held_out", {
        outcomes: [...heldOut.outcomes, { ...slot, case: "case-30" }],
      }),
    ],
    ["STAGES_REQUIRED", "an unusual name of a stage", withUnusualStage(regression)],
    [
      "STAGES_NOT_ALLOWED",
      "an unusual name of a stage",
      withUnusualStage({ ...without(without(external, "cases"), "outcomes"), stages: {} }),
    ],
    [
      "SLOT_RECORDED_TWICE",
      "the same repeat",
      withStage(regression, "held_out", { outcomes: [...heldOut.outcomes, slot] }),
    ],
    [
      "ONE_RUN_FOR_TWO_ARMS",
      "the same run",
      { ...external, outcomes: [slot, { ...slot, arm: "candidate" }] },
    ],
    [
      "ONE_RUN_FOR_TWO_ARMS",
      "the same run in one of two stages",
      withStage(regression, "held_out", { outcomes: [slot, { ...slot, arm: "candidate" }] }),
    ],
    [
      "ONE_RUN_FOR_TWO_ARMS",
      "the run of another repeat",
      { ...external, outcomes: [slot, { ...slot, arm: "candidate", repeat: 1 }] },
    ],
    ["DECLINE_NOT_REACHABLE", "4 cases", one.nonRegression([["pass", "pass", 4]])],
    [
      "DECLINE_NOT_REACHABLE",
      "4 cases in held_out",
      two.nonRegression(done, { state: "not_run", planned: 4 }),
    ],
    [
      "SCREEN_DOES_NOT_AGREE",
      "the mark is false",
      withStage(regression, "held_in", { screen_passed: false }),
    ],
  ])("%s: %s", (expected, _name, record) => {
    expect(code(record)).toBe(expected)
  })

  it.each<[string, unknown]>([
    ["the smallest error", { ...improvement, error_per_direction: "0.000001" }],
    ["the largest threshold", { ...improvement, improvement_threshold: "0.999999" }],
    ["the largest number", { ...external, outcomes: [{ ...slot, repeat: 2 ** 53 - 1 }] }],
    ["a margin of 0", { ...regression, margin: "0" }],
    [
      "the same run text for different cases",
      { ...external, outcomes: [slot, { ...slot, case: "case-1", arm: "candidate" }] },
    ],
    ["5 cases in held_out", two.nonRegression(done, { state: "not_run", planned: 5 })],
    ["4 cases in held_in", two.nonRegression({ done: [["pass", "pass", 4]] }, done)],
    ["an input that agrees", { ...regression, one_means_of_input: "pass", violation_value: 0 }],
    [
      "an unknown run of goppi for a blank",
      withStage(regression, "held_out", {
        outcomes: heldOut.outcomes.map((entry, index) =>
          index === 0 ? { ...entry, outcome: "abstained", run: null } : entry,
        ),
      }),
    ],
    ["a run of one character", { ...external, outcomes: [{ ...slot, run: "1" }] }],
    ["one planned case", one.improvement([["pass", "pass", 1]])],
    ["an unknown run of an external test", { ...external, outcomes: [{ ...slot, run: null }] }],
    [
      "two unknown runs of an external test",
      {
        ...external,
        outcomes: [
          { ...slot, run: null },
          { ...slot, run: null, arm: "candidate" },
        ],
      },
    ],
    [
      "the same group in the two stages",
      two.nonRegression(
        { done: groupedWork(twentyGroups) },
        { done: groupedWork(twentyGroups) },
        { has_groups: true },
      ),
    ],
  ])("accepts %s", (_name, record) => {
    expect(code(record)).toBeNull()
  })

  // Each entry breaks one line and leaves the lines before it. So a pair must give the first one.
  const breaks: readonly (readonly [string, Loose])[] = [
    ["OUTCOME_MEANING_REQUIRED", { one_means: undefined }],
    ["HARM_MARGIN_WITH_QUESTION", { harm_margin: "0.1" }],
    ["CONTROL_ARM_NOT_ALLOWED", { third_arm: true }],
    ["DECIMAL_TEXT", { harm_margin: undefined, maximum_case_drop_rate: "0.10" }],
    ["ERROR_INVALID", { error_per_direction: "0.01" }],
    ["IMPROVEMENT_THRESHOLD_INVALID", { improvement_threshold: "0.2" }],
    ["MARGIN_TOO_LARGE", { margin: "0.3" }],
    ["MISSING_OUTCOMES_INVALID", { missing_outcomes: undefined }],
    ["MINIMUM_PAIRS_INVALID", { minimum_pairs: 3 }],
    ["SCREEN_CLAIM_NOT_ALLOWED", { screen_requires: ["data_completeness"] }],
    ["GROUP_REQUIRED", { has_groups: true }],
  ]
  it("gives the first line of the table for each two lines that apply", () => {
    const base = { ...regression, screen_requires: [] as readonly string[] }
    const pairs = breaks.flatMap(([first, change], index) =>
      breaks.slice(index + 1).map(([second, next]) => ({ first, second, change, next })),
    )
    const wrong = pairs.filter(({ first, second, change, next }) => {
      const needsClaim = first === "DECIMAL_TEXT" || second === "DECIMAL_TEXT"
      const claims = needsClaim ? { screen_requires: ["data_completeness"] } : {}
      const record = Object.fromEntries(
        Object.entries({ ...base, ...next, ...change, ...claims }).filter(
          ([, value]) => value !== undefined,
        ),
      )
      return code(record) !== first
    })
    expect(wrong).toEqual([])
  })

  it.each<[string, string, unknown]>([
    [
      "COMPARISON_NEEDS_PASS_OUTCOMES",
      "HARM_MARGIN_WITH_QUESTION",
      { ...regression, one_means: "bad_event", harm_margin: "0.1" },
    ],
    [
      "HARM_MARGIN_WITH_QUESTION",
      "QUESTION_REQUIRED",
      { ...regression, harm_margin: "0.1", question: "same" },
    ],
    [
      "IMPROVEMENT_THRESHOLD_INVALID",
      "MARGIN_REQUIRED",
      { ...without(regression, "margin"), improvement_threshold: "0.2" },
    ],
    ["MARGIN_NOT_ALLOWED", "MARGIN_TOO_LARGE", { ...improvement, margin: "0.3" }],
    [
      "MINIMUM_PAIRS_INVALID",
      "STAGES_REQUIRED",
      { ...without(regression, "stages"), minimum_pairs: 1 },
    ],
    [
      "CASE_DROP_RATE_INVALID",
      "OUTCOMES_WITHOUT_EVALUATION",
      {
        ...withStage(two.improvement(done, notRun) as Loose, "held_out", { outcomes: [] }),
        screen_requires: ["data_completeness"],
      },
    ],
    [
      "OUTCOMES_WITHOUT_EVALUATION",
      "GROUP_REQUIRED",
      {
        ...withStage(two.nonRegression(done, notRun) as Loose, "held_out", { outcomes: [] }),
        has_groups: true,
      },
    ],
    [
      "GROUP_REQUIRED",
      "CASE_IN_TWO_STAGES",
      { ...withStage(regression, "held_in", heldOut), has_groups: true },
    ],
    [
      "CASE_IN_TWO_STAGES",
      "CASE_NOT_PLANNED",
      withStage(regression, "held_in", {
        ...heldOut,
        outcomes: [{ ...slot, case: "other" }],
      }),
    ],
    [
      "GROUP_REQUIRED",
      "CASE_NOT_PLANNED",
      { ...external, has_groups: true, outcomes: [{ ...slot, case: "other" }] },
    ],
    [
      "CASE_NOT_PLANNED",
      "SLOT_RECORDED_TWICE",
      { ...external, outcomes: [slot, slot, { ...slot, case: "other" }] },
    ],
    [
      "SLOT_RECORDED_TWICE",
      "ONE_RUN_FOR_TWO_ARMS",
      { ...external, outcomes: [slot, slot, { ...slot, arm: "candidate" }] },
    ],
  ])("gives %s before %s", (expected, _later, record) => {
    expect(code(record)).toBe(expected)
  })

  it("refuses the same case in two stages at the lock", () => {
    const record = withStage(two.nonRegression(notRun, notRun) as Loose, "held_in", {
      cases: heldOut.cases,
    })
    expect(comparisonPlanNotices(planOf(record))).toMatchObject({
      code: "CASE_IN_TWO_STAGES",
    })
  })

  it("looks at the calculation after all other lines", () => {
    const four = { done: [["pass", "pass", 4]] as readonly Row[] }
    const record = two.nonRegression({ ...four, mark: false }, four) as Loose
    expect(code(record)).toBe("DECLINE_NOT_REACHABLE")
    expect(code({ ...record, has_groups: true })).toBe("GROUP_REQUIRED")
  })
})

describe("the claims that a plan requires", () => {
  const plans = {
    improvement: two.improvement(notRun, notRun) as Loose,
    non_regression: two.nonRegression(notRun, notRun) as Loose,
  }
  const lock = (record: unknown, claims: object) => {
    const value = comparisonPlanNotices(planOf(record, claims))
    return value.kind === "refused" ? value.code : null
  }

  // The places at which a plan can require the claim: question and stage.
  it.each<[string, readonly string[]]>([
    ["target_improvement", ["improvement held_in"]],
    ["data_completeness", ["improvement held_in"]],
    ["non_regression", []],
    ["confirmation_readiness", []],
    ["evaluation_reliability", []],
    ["catastrophe_absence", []],
    ["selection_validity", []],
    // A name that the table does not have.
    ["catastrophe_absense", []],
    ["toString", []],
    ["", []],
  ])("permits %s at its places only", (claim, places) => {
    const permitted = Object.entries(plans).flatMap(([question, plan]) =>
      (["held_in", "held_out"] as const).flatMap((stage) => {
        const rate =
          claim === "data_completeness" && question === "improvement" && stage === "held_in"
        const record = rate ? { ...plan, maximum_case_drop_rate: "0.1" } : plan
        const refused = lock(record, { ...noClaims, [stage]: [claim] })
        expect([null, "SCREEN_CLAIM_NOT_ALLOWED", "REQUIRED_CLAIM_NOT_ALLOWED"]).toContain(refused)
        return refused === null ? [`${question} ${stage}`] : []
      }),
    )
    expect(permitted).toEqual(places)
  })

  it("refuses a claim after an allowed claim in held_in", () => {
    const claims = { ...noClaims, held_in: ["target_improvement", "non_regression"] }
    expect(lock(plans.improvement, claims)).toBe("REQUIRED_CLAIM_NOT_ALLOWED")
  })

  // The claims of `held_in` are the claims of the screen, and that line comes first.
  it.each(["target_improvement", "data_completeness"])(
    "refuses %s for non_regression as a claim of the screen",
    (claim) => {
      const claims = { held_in: [claim], held_out: ["non_regression"] }
      expect(lock(plans.non_regression, claims)).toBe("SCREEN_CLAIM_NOT_ALLOWED")
    },
  )

  const once = "The question asks it. It is not a claim of a stage."
  const missing = "`missing_outcomes` already says what a missing outcome does."
  const ready = "No run of goppi measures it yet: confirmation is disabled."
  it.each<[keyof typeof plans, "held_in" | "held_out", string, string]>([
    ["improvement", "held_out", "target_improvement", "in `held_in` only."],
    ["improvement", "held_out", "data_completeness", missing],
    ["improvement", "held_in", "non_regression", once],
    ["improvement", "held_out", "confirmation_readiness", ready],
    [
      "improvement",
      "held_in",
      "catastrophe_absence",
      "critical failure counts without this claim.",
    ],
    ["non_regression", "held_out", "selection_validity", "No run of goppi measures it yet."],
    ["improvement", "held_out", "evaluation_reliability", "No run of goppi measures it yet."],
    ["non_regression", "held_in", "cost", "There is no claim with this name."],
    ["non_regression", "held_in", "target_improvement", "not the question of `non_regression`."],
    ["non_regression", "held_in", "data_completeness", missing],
    ["non_regression", "held_out", "target_improvement", "not the question of `non_regression`."],
    ["non_regression", "held_out", "data_completeness", missing],
  ])("tells for %s and %s to remove %s", (question, stage, claim, why) => {
    const claims = { ...noClaims, [stage]: [claim] }
    const refused = comparisonPlanNotices(planOf(plans[question], claims))
    const message = refused.kind === "refused" ? refused.message : ""
    expect(message).toContain(`Remove \`${claim}\`, required for \`${stage}\`. `)
    expect(message).toContain(why)
    expect(message).not.toMatch(/screen_requires/)
  })

  it("names the claims that are possible for each stage with a wrong claim", () => {
    const message = (question: keyof typeof plans, held_in: string[], held_out: string[]) =>
      comparisonPlanNotices(planOf(plans[question], { held_in, held_out }))
    const both = "Possible for `held_in`: `target_improvement`, `data_completeness`."
    const none = (stage: string) => `No claim is possible for \`${stage}\`: leave its list empty.`
    const ends = (text: string) => ({
      message: expect.stringMatching(new RegExp(`name\\. ${text}$`)),
    })
    expect(message("improvement", ["cost", "price"], [])).toMatchObject(ends(both))
    expect(message("improvement", ["cost"], ["cost"])).toMatchObject(
      ends(`${both} ${none("held_out")}`),
    )
    expect(message("non_regression", ["cost"], ["cost"])).toMatchObject(
      ends(`${none("held_in")} ${none("held_out")}`),
    )
    expect(message("non_regression", ["data_completeness"], [])).toMatchObject({
      code: "SCREEN_CLAIM_NOT_ALLOWED",
      message: expect.stringContaining(none("held_in")),
    })
  })

  it("names each wrong claim of the two stages", () => {
    const claims = { held_in: ["non_regression"], held_out: ["data_completeness"] }
    expect(comparisonPlanNotices(planOf(plans.improvement, claims))).toMatchObject({
      message: expect.stringMatching(
        /`non_regression`, .*`held_in`.*`data_completeness`, .*`held_out`/,
      ),
    })
  })

  it("tells which claim of a record the comparison does not calculate", () => {
    const record = { ...improvement, screen_requires: ["target_improvement", "cost"] }
    const refused = answerComparisonQuestion(record)
    expect(refused).toMatchObject({
      code: "SCREEN_CLAIM_NOT_ALLOWED",
      message: expect.stringContaining("Remove `cost`, required for `held_in`. There is no claim"),
    })
    expect(refused).not.toMatchObject({
      message: expect.stringContaining("Remove `target_improvement`"),
    })
  })

  it("comes before the rate, and the rate needs the claim of held_in", () => {
    const complete = { ...noClaims, held_in: ["data_completeness"] }
    const rate = { ...plans.improvement, maximum_case_drop_rate: "0.1" }
    const refused = { ...complete, held_out: ["non_regression"] }
    expect(lock(plans.improvement, refused)).toBe("REQUIRED_CLAIM_NOT_ALLOWED")
    expect(lock(plans.improvement, complete)).toBe("CASE_DROP_RATE_INVALID")
    expect(lock(rate, complete)).toBeNull()
    expect(lock(rate, noClaims)).toBe("RECORD_FORM_INVALID")
    expect(lock(rate, { ...noClaims, held_out: ["data_completeness"] })).toBe("RECORD_FORM_INVALID")
  })

  const plan = planOf(plans.improvement) as Loose
  it.each<[string, unknown]>([
    ["mixed_order_kept", { ...planOf(external), mixed_order_kept: null }],
    ["outcomes", { ...planOf(external), outcomes: [] }],
    ["screen_requires", { ...plan, screen_requires: [] }],
    ["stages.held_in.state", withStage(plan, "held_in", { state: "not_run" })],
    ["stages.held_out.state", withStage(plan, "held_out", { state: "evaluated" })],
    ["stages.held_in.outcomes", withStage(plan, "held_in", { outcomes: [] })],
    ["stages.held_out.outcomes", withStage(plan, "held_out", { outcomes: [] })],
  ])("refuses a plan with %s", (field, wrong) => {
    expect(comparisonPlanNotices(wrong)).toMatchObject({
      code: "RECORD_FORM_INVALID",
      message: expect.stringContaining(`A plan has no \`${field}\`.`),
    })
  })

  it.each<[string, unknown]>([
    ["no list", undefined],
    ["null", null],
    ["a text", "target_improvement"],
    ["a number in the list", [1]],
    ["the same name two times", ["cost", "cost"]],
  ])("refuses %s as the required claims of a stage", (_name, required_claims) => {
    for (const stage of ["held_in", "held_out"] as const)
      expect(comparisonPlanNotices(withStage(plan, stage, { required_claims }))).toMatchObject({
        code: "RECORD_FORM_INVALID",
        message: expect.stringContaining(`\`stages.${stage}.required_claims\``),
      })
  })

  const { held_in, held_out } = plan.stages as Record<string, Loose>
  const withoutHeldIn = { ...plan, stages: { held_out } }
  it.each<[string, unknown, string | null]>([
    ["no record", null, "RECORD_FORM_INVALID"],
    ["null stages", { ...plan, stages: null }, "RECORD_FORM_INVALID"],
    ["a list of stages", { ...plan, stages: [] }, "RECORD_FORM_INVALID"],
    ["a number as a stage", { ...plan, stages: { held_in: 1, held_out } }, "RECORD_FORM_INVALID"],
    ["claims next to the stages", { ...plan, required_claims: [] }, "RECORD_FORM_INVALID"],
    ["no stages", without(plan, "stages"), "STAGES_REQUIRED"],
    [
      "no stages and a case drop rate",
      { ...without(plan, "stages"), maximum_case_drop_rate: "0.1" },
      "STAGES_REQUIRED",
    ],
    [
      "a text rate without held_in",
      { ...withoutHeldIn, maximum_case_drop_rate: "0.1" },
      "STAGES_REQUIRED",
    ],
    [
      "a numeric rate without held_in",
      { ...withoutHeldIn, maximum_case_drop_rate: 0.1 },
      "RECORD_FORM_INVALID",
    ],
    [
      "a noncanonical rate without held_in",
      { ...withoutHeldIn, maximum_case_drop_rate: "0.10" },
      "DECIMAL_TEXT",
    ],
    [
      "an invalid minimum before a missing held_in",
      { ...withoutHeldIn, maximum_case_drop_rate: "0.1", minimum_pairs: 0 },
      "MINIMUM_PAIRS_INVALID",
    ],
    [
      "null held_in and a case drop rate",
      { ...plan, stages: { held_in: null, held_out }, maximum_case_drop_rate: "0.1" },
      "RECORD_FORM_INVALID",
    ],
    [
      "a rate with no claim in a present held_in",
      { ...plan, stages: { held_in }, maximum_case_drop_rate: "0.1" },
      "RECORD_FORM_INVALID",
    ],
    ["one stage", { ...plan, stages: { held_in } }, "STAGES_REQUIRED"],
    [
      "one stage and same_batch",
      { ...plan, stages: { same_batch: {}, held_out } },
      "STAGES_REQUIRED",
    ],
    ["another stage", { ...plan, stages: { held_in, held_out, other: 1 } }, "STAGES_REQUIRED"],
    ["an unusual stage", withUnusualStage(plan), "STAGES_REQUIRED"],
    ["same_batch", { ...plan, stages: { same_batch: { state: 1 }, held_in, held_out } }, null],
    ["same_batch set to null", { ...plan, stages: { same_batch: null, held_in, held_out } }, null],
    ["stages of an external test", { ...planOf(external), stages: {} }, "RECORD_FORM_INVALID"],
  ])("reads a plan with %s", (_name, value, expected) => {
    const read = comparisonPlanNotices(value)
    expect(read.kind === "refused" ? read.code : null).toBe(expected)
  })

  it("does not permit same_batch in a record", () => {
    const stages = { ...(improvement.stages as Loose), same_batch: {} }
    expect(code({ ...improvement, stages })).toBe("STAGES_REQUIRED")
  })

  it("is not a check of a record", () => {
    expect(code({ ...regression, required_claims: noClaims })).toBe("RECORD_FORM_INVALID")
    expect(lock(external, noClaims)).toBeNull()
  })
})

describe("the form of a record", () => {
  it.each<[string, unknown]>([
    ["no record", null],
    ["a list", []],
    ["an unknown field", { ...regression, comment: "" }],
    ["an unknown field of a stage", withStage(regression, "held_out", { screen_passed: true })],
    ["cases next to stages", { ...regression, cases: heldOut.cases }],
    ["outcomes next to stages of an external test", { ...external, stages: {} }],
    ["harm_margin with a margin", { ...policy, margin: "0.1" }],
    ["harm_margin with a threshold", { ...policy, improvement_threshold: "0.1" }],
    ["harm_margin of an external test", { ...policy, source: "external" }],
    ["a run without a character", { ...external, outcomes: [{ ...slot, run: "" }] }],
    ["a violation value as text", { ...regression, violation_value: "0" }],
    ["true as text", { ...regression, third_arm: "no" }],
    ["true as a number", { ...regression, independence_declared: 1 }],
    ["a null margin", { ...regression, margin: null }],
    ["a null rate", { ...improvement, maximum_case_drop_rate: null }],
    ["null stages", { ...regression, stages: null }],
    ["a list of stages", { ...regression, stages: [] }],
    ["an absent declaration", without(regression, "independence_declared")],
    ["an absent order", without(regression, "mixed_order_kept")],
    ["an absent source", without(regression, "source")],
    ["another source", { ...regression, source: "other" }],
    ["absent claims of goppi", without(regression, "screen_requires")],
    ["claims of an external test", { ...external, screen_requires: [] }],
    ["the same claim two times", { ...improvement, screen_requires: ["cost", "cost"] }],
    ["a rate with no effect", { ...improvement, maximum_case_drop_rate: "0.1" }],
    [
      "a record rate without held_in",
      {
        ...improvement,
        stages: without(improvement.stages as Loose, "held_in"),
        maximum_case_drop_rate: "0.1",
      },
    ],
    ["a number that is too large", { ...improvement, minimum_pairs: 2 ** 53 }],
    ["a number that is too small", { ...policy, violation_value: -(2 ** 53) }],
    ["a repeat that is too large", { ...external, outcomes: [{ ...slot, repeat: 2 ** 53 }] }],
    ["minimum pairs as text", { ...improvement, minimum_pairs: "5" }],
    ...Object.entries({
      "an unknown field of a case": { cases: [{ case: "a", name: "b" }] },
      "a null group of a case": { cases: [{ case: "a", group: null }] },
      "a case that is a number": { cases: [{ case: 1 }] },
      "an unknown field of a slot": { outcomes: [{ ...slot, comment: "" }] },
      "a null outcome": { outcomes: [{ ...slot, outcome: null }] },
      "a run that is a number": { outcomes: [{ ...slot, run: 1 }] },
      "a repeat that is too large": { outcomes: [{ ...slot, repeat: 2 ** 53 }] },
      "a repeat that is too small": { outcomes: [{ ...slot, repeat: -(2 ** 53) }] },
      "a repeat as text": { outcomes: [{ ...slot, repeat: "1" }] },
      "an arm that is a number": { outcomes: [{ ...slot, arm: 1 }] },
      "a null arm": { outcomes: [{ ...slot, arm: null }] },
      "null cases": { cases: null },
    }).map(([name, cases]): [string, unknown] => [
      `no stages, and ${name}`,
      { ...without(regression, "stages"), ...cases },
    ]),
    ["an absent mark", withStage(regression, "held_in", { screen_passed: undefined })],
    [
      "an absent claim value",
      withStage(regression, "held_out", { other_claims_passed: undefined }),
    ],
    ["another state", withStage(regression, "held_in", { state: "paused" })],
    ["no planned case", withStage(regression, "held_in", { cases: [], outcomes: [] })],
    ["a case two times", { ...external, cases: [...heldOut.cases, { case: "case-0" }] }],
    ["a group without groups", { ...external, cases: [{ case: "case-0", group: "g" }] }],
    ["a null group", { ...external, has_groups: true, cases: [{ case: "case-0", group: null }] }],
    ["absent outcomes", without(external, "outcomes")],
    ["a repeat below 0", { ...external, outcomes: [{ ...slot, repeat: -1 }] }],
    ["a fractional repeat", { ...external, outcomes: [{ ...slot, repeat: 1.5 }] }],
    ["another arm", { ...external, outcomes: [{ ...slot, arm: "control" }] }],
    [
      "another arm inside held_out",
      withStage(regression, "held_out", { outcomes: [{ ...slot, arm: "x" }] }),
    ],
    [
      "an unknown run of goppi",
      withStage(regression, "held_out", {
        outcomes: [{ ...slot, run: null }, ...heldOut.outcomes.slice(1)],
      }),
    ],
    ...["fail", "agent_timeout"].map((outcome): [string, unknown] => [
      `an unknown run of goppi with ${outcome}`,
      withStage(regression, "held_out", {
        outcomes: [{ ...slot, outcome, run: null }, ...heldOut.outcomes.slice(1)],
      }),
    ]),
  ])("refuses %s before each other code", (_name, record) => {
    expect(code(record)).toBe("RECORD_FORM_INVALID")
    if (typeof record === "object" && record !== null && !Array.isArray(record))
      expect(code({ ...record, one_means: "good" })).toBe("RECORD_FORM_INVALID")
  })

  it.each([
    [{ ...regression, margin: 0.1 }, "RECORD_FORM_INVALID", 'Field: `margin`. Write "0.1".'],
    [{ ...regression, margin: "0.10" }, "DECIMAL_TEXT", 'Field: `margin`. Write "0.1".'],
    [{ ...regression, margin: "00.0" }, "DECIMAL_TEXT", 'Field: `margin`. Write "0".'],
    [{ ...regression, margin: ".05" }, "DECIMAL_TEXT", 'Field: `margin`. Write "0.05".'],
    [{ ...regression, margin: "0.1234560" }, "DECIMAL_TEXT", 'Write "0.123456".'],
    [{ ...regression, margin: "-0.1" }, "DECIMAL_TEXT", /`margin`\.$/],
    [{ ...regression, margin: "0.1234567" }, "DECIMAL_TEXT", /`margin`\.$/],
    [{ ...regression, margin: "" }, "DECIMAL_TEXT", /`margin`\.$/],
    [{ ...regression, one_means: "bad_event" }, "COMPARISON_NEEDS_PASS_OUTCOMES", "max_violations"],
    [withStage(regression, "held_in", { state: "x" }), "RECORD_FORM_INVALID", "stages.held_in"],
  ])("tells what to write: %#", (record, expected, message) => {
    const refused = answerComparisonQuestion(record)
    expect(refused).toMatchObject({ kind: "refused", code: expected })
    expect(refused).toHaveProperty(
      "message",
      typeof message === "string"
        ? expect.stringContaining(message)
        : expect.stringMatching(message),
    )
  })
})
