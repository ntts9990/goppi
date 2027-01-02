import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { MeasurementContractError } from "../../src/measurement/errors.js"
import {
  decideExchangedOutcomes,
  decidePairedCases,
  decidePairedOutcomes,
  type EqualCasesPlan,
  type PairedCaseDecision,
  type PairedCaseInput,
  type PairedCaseTable,
  type PairedOutcomeDecision,
  type PairedOutcomeInput,
  pairedCaseTable,
  planPairedCases,
} from "../../src/measurement/paired-case-decision.js"

type Outcome = PairedOutcomeInput["outcomes"][number]
type OutcomeRow = Outcome & Readonly<{ count: number }>
type Shared = Readonly<{
  method: string
  tables: readonly (PairedCaseTable & Readonly<{ digest: string }>)[]
  samples: readonly Readonly<{
    name: string
    input: PairedCaseInput
    expected: Pick<
      PairedCaseDecision,
      "method" | "state" | "reason" | "statistic" | "probability"
    > &
      Readonly<{ lower_limit?: string }>
  }>[]
  outcome_samples: readonly Readonly<{
    name: string
    input: Omit<PairedOutcomeInput, "outcomes"> & Readonly<{ outcomes: readonly OutcomeRow[] }>
    expected: Omit<
      PairedOutcomeDecision,
      "statistic" | "probability" | "lower_limit" | "required_improved"
    >
  }>[]
  planning: readonly Readonly<{
    name: string
    input: EqualCasesPlan
    expected: ReturnType<typeof planPairedCases>
  }>[]
  refused: readonly Readonly<{ name: string; input: PairedCaseInput }>[]
}>

const SAMPLES_SHA256 = "945fed713858cdd439a495f8b548654d1b24c2fb5c2666f99134f5544b4c71ce"
// The rule permits this difference for a calculated number. It never decides a result.
const TOLERANCE = 1e-10

const bytes = readFileSync(
  new URL("../../fixtures/conformance/paired-case-decision-v1/samples.json", import.meta.url),
)
const shared = JSON.parse(bytes.toString("utf8")) as Shared

const plan = { cases: 20, threshold: "0.05", error_per_direction: "0.05" }
const valid: PairedCaseInput = { ...plan, improved: 9, worsened: 0, cases_independent: true }

describe("shared paired case samples", () => {
  it("keeps the bytes of the source file", () => {
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(SAMPLES_SHA256)
    const { tables, samples, outcome_samples, planning, refused } = shared
    const counts = [tables, samples, outcome_samples, planning, refused].map(({ length }) => length)
    expect(counts).toEqual([520, 123, 23, 18, 20])
    // A new kind of entry or a new expected field must not be skipped without a decision here.
    const lists = Object.entries(shared).filter(([, value]) => Array.isArray(value))
    expect(lists.map(([name]) => name).sort()).toEqual([
      "outcome_samples",
      "planning",
      "refused",
      "samples",
      "tables",
    ])
    const fields = new Set(samples.flatMap(({ expected }) => Object.keys(expected)))
    // goppi does not give `worst_truth`.
    expect([...fields].sort()).toEqual([
      "lower_limit",
      "method",
      "probability",
      "reason",
      "state",
      "statistic",
      "worst_truth",
    ])
  })

  it.each(shared.tables)(
    "gives the table for $planned_cases cases at the threshold $threshold",
    ({ digest, ...table }) => {
      const { stage, planned_cases: cases, alpha: error_per_direction, threshold } = table
      const actual = pairedCaseTable({ stage, cases, threshold, error_per_direction })
      expect(actual).toStrictEqual({ table, digest })
    },
  )

  it.each(shared.samples)("gives the expected result for $name", ({ input, expected }) => {
    const { statistic, probability, lower_limit, ...actual } = decidePairedCases(input)
    const { method, state, reason } = expected
    expect(actual).toMatchObject({ method, state, reason })
    expectClose(statistic, expected.statistic)
    if (probability === null || expected.probability === null)
      expect(probability).toBe(expected.probability)
    else expectClose(probability, expected.probability)
    // The source has no lower limit for some results of 100 or 200 cases.
    if (expected.lower_limit !== undefined || probability === null)
      expect(lower_limit).toBe(expected.lower_limit ?? null)
    else expect(Number(lower_limit) >= Number(input.threshold)).toBe(state === "above")
  })

  it.each(shared.outcome_samples)("counts and decides $name", ({ input, expected }) => {
    const { statistic, probability, lower_limit, required_improved, ...actual } =
      decidePairedOutcomes({ ...input, outcomes: expand(input.outcomes) })
    expect(actual).toStrictEqual(expected)
    const { improved, worsened } = expected
    const { outcomes: _outcomes, ...declared } = input
    expect({ statistic, probability, lower_limit, required_improved }).toStrictEqual(
      calculated(decidePairedCases({ ...declared, improved, worsened })),
    )
  })

  it.each(shared.planning)("gives the numbers of $name", ({ input, expected }) => {
    const actual = planPairedCases(input)
    expect(actual.required_improved_without_worsened).toBe(
      expected.required_improved_without_worsened,
    )
    expectClose(actual.chance_of_above, expected.chance_of_above)
  })

  it.each(shared.refused)("refuses $name", ({ input }) => {
    const field = input.threshold === "0.05" ? "error_per_direction" : "threshold"
    expect(refusal(() => decidePairedCases(input))).toMatchObject({ issues: [{ path: [field] }] })
  })
})

describe("paired case input", () => {
  it.each<[string, unknown, string[]]>([
    ["zero cases", { cases: 0, improved: 0 }, ["cases"]],
    ["fractional cases", { cases: 20.5 }, ["cases"]],
    ["NaN cases", { cases: Number.NaN }, ["cases"]],
    ["infinite cases", { cases: Infinity }, ["cases"]],
    ["cases as text", { cases: "20" }, ["cases"]],
    ["a negative improved count", { improved: -1 }, ["improved"]],
    ["a fractional improved count", { improved: 0.5 }, ["improved"]],
    ["a NaN improved count", { improved: Number.NaN }, ["improved"]],
    ["a negative worsened count", { worsened: -1 }, ["worsened"]],
    ["an infinite worsened count", { worsened: Infinity }, ["worsened"]],
    ["more changed cases than planned cases", { worsened: 12 }, []],
    ["more changed cases than 201 planned cases", { cases: 201, worsened: 193 }, []],
    ["a NaN threshold", { threshold: Number.NaN }, ["threshold"]],
    ["an infinite threshold", { threshold: "Infinity" }, ["threshold"]],
    ["a line end after the threshold", { threshold: "0.05\n" }, ["threshold"]],
    ["digits that are not ASCII", { threshold: "0.0٥" }, ["threshold"]],
    ["a threshold with more digits than a number", { threshold: "9".repeat(400) }, ["threshold"]],
    ["a negative error", { error_per_direction: "-0.05" }, ["error_per_direction"]],
    ["an absent declaration", { cases_independent: undefined }, ["cases_independent"]],
    ["a declaration as text", { cases_independent: "true" }, ["cases_independent"]],
    ["a declaration about the arms", { arms_separate: true }, []],
  ])("refuses %s", (_name, change, path) => {
    const error = refusal(() =>
      decidePairedCases({ ...valid, ...(change as Partial<PairedCaseInput>) }),
    )
    expect(error).toMatchObject({ code: "invalid_contract", issues: [{ path }] })
  })

  it.each<[string, unknown, (string | number)[]]>([
    ["more recorded cases than planned cases", { cases: 1 }, []],
    [
      "a slot without an outcome",
      { outcomes: [{ baseline: "pass" }] },
      ["outcomes", 0, "candidate"],
    ],
    ["negative zero as the threshold", { threshold: "-0" }, ["threshold"]],
  ])("refuses %s for both questions", (_name, change, path) => {
    const outcomes = expand([row("fail", "pass", 2)])
    const input = { ...plan, outcomes, cases_independent: true, ...(change as object) }
    for (const decide of [decidePairedOutcomes, decideExchangedOutcomes])
      expect(refusal(() => decide(input))).toMatchObject({ issues: [{ path }] })
  })

  it.each<[string, Partial<EqualCasesPlan>, string[]]>([
    ["more than 200 cases", { cases: 201 }, ["cases"]],
    ["a negative probability", { worsen: "-0.05" }, ["worsen"]],
    ["probabilities that add to more than 1", { improve: "0.95", worsen: "0.050001" }, []],
    ["a probability with an exponent", { improve: "3e-1" }, ["improve"]],
  ])("refuses planning numbers for %s", (_name, change, path) => {
    const input = { ...plan, improve: "0.3", worsen: "0.05", ...change }
    expect(refusal(() => planPairedCases(input))).toMatchObject({ issues: [{ path }] })
  })

  it("refuses a table for more than 200 cases", () => {
    const large = { ...plan, stage: "held_out", cases: 201 } as const
    expect(refusal(() => pairedCaseTable(large))).toMatchObject({ issues: [{ path: ["cases"] }] })
  })

  it("gives the same result for zeros at the end of a fraction", () => {
    const zeros = { threshold: "0.050", error_per_direction: "0.050000" }
    expect(decidePairedCases({ ...valid, ...zeros })).toStrictEqual(decidePairedCases(valid))
    expect(pairedCaseTable({ ...plan, ...zeros, stage: "held_in" })).toStrictEqual(
      pairedCaseTable({ ...plan, stage: "held_in" }),
    )
  })
})

describe("paired case table", () => {
  it("has the digest of the example in the rule text", () => {
    const { table, digest } = pairedCaseTable({ ...plan, stage: "held_out" })
    expect(table.required_improved).toEqual([6, 8, 10, 12, 14, 15])
    expect(digest).toBe("sha256:6d31582d276357249bc7adadd34fcd087452fc5b56e79919832c86e5e788b271")
  })

  it("has a different digest for each stage, and the same array", () => {
    const [heldIn, heldOut] = (["held_in", "held_out"] as const).map((stage) =>
      pairedCaseTable({ ...plan, stage }),
    )
    expect(heldIn?.table).toStrictEqual({ ...heldOut?.table, stage: "held_in" })
    const text =
      '{"alpha":"0.05","planned_cases":20,"required_improved":[6,8,10,12,14,15],' +
      '"schema":"goppi_eosa.paired_case_decision_table.v1","stage":"held_in","threshold":"0.05"}'
    expect(heldIn?.digest).toBe(`sha256:${createHash("sha256").update(text).digest("hex")}`)
  })

  it("gives results with equal statistics the same answer", () => {
    // (8, 0) and (15, 3) have the statistic sqrt(8), but not the same last digit. The largest
    // probability with the two results is 0.5^8 = 0.0039. Without (8, 0) it is 0.00377, and that is
    // less than the error. So a rounding error could make (15, 3) alone above.
    const { table } = pairedCaseTable({
      cases: 18,
      threshold: "0",
      error_per_direction: "0.0038",
      stage: "held_out",
    })
    expect(table.required_improved).toEqual([9, 11, 13])
  })

  it("needs no fewer improved cases than the example of the rule text permits", () => {
    // k cases always change, and the other cases never change. All k cases improve with the
    // probability ((1 + t * n / k) / 2)^k. One fewer case than the table needs is not sufficient.
    const expected = [0.0551, 0.0778, 0.0662, 0.0563]
    for (const [index, cases] of [12, 20, 50, 100].entries()) {
      const { table } = pairedCaseTable({ ...plan, stage: "held_out", cases })
      const changed = Number(table.required_improved[0]) - 1
      const real = ((1 + (0.05 * cases) / changed) / 2) ** changed
      expect(real).toBeCloseTo(expected[index] ?? 0, 4)
      const result = decidePairedCases({ ...valid, cases, improved: changed })
      expect(result.state).toBe("withheld")
      expect(Number(result.probability)).toBeGreaterThanOrEqual(real)
    }
  })
})

describe("paired case result", () => {
  it("uses the first line of step 9 that applies", () => {
    const large = { ...valid, cases: 201, improved: 201 }
    const noValue = { probability: null, lower_limit: null, required_improved: null }
    for (const cases_independent of [false, null])
      expect(decidePairedCases({ ...large, cases_independent })).toMatchObject({
        ...noValue,
        state: "withheld",
        reason: "independence_not_declared",
      })
    expect(decidePairedCases(large)).toMatchObject({
      ...noValue,
      state: "withheld",
      reason: "too_many_cases",
    })
  })

  it("agrees with the table for each result of 12 cases, and the limit agrees with the state", () => {
    for (const threshold of ["-0.137", "0", "0.05"]) {
      const small = { cases: 12, threshold, error_per_direction: "0.05" }
      const { required_improved } = pairedCaseTable({ ...small, stage: "held_out" }).table
      const states = new Set<string>()
      for (let worsened = 0; worsened <= 12; worsened += 1)
        for (let improved = 0; improved + worsened <= 12; improved += 1) {
          const counts = { improved, worsened, cases_independent: true }
          const result = decidePairedCases({ ...small, ...counts })
          const isAbove = improved >= (required_improved[worsened] ?? Infinity)
          expect(result.required_improved).toStrictEqual(required_improved)
          expect(result.state).toBe(isAbove ? "above" : "withheld")
          expect(result.reason).toBe(isAbove ? null : "not_enough_improved_cases")
          expect(Number(result.probability) <= 0.05).toBe(isAbove)
          expect(Number(result.lower_limit) >= Number(threshold)).toBe(isAbove)
          states.add(result.state)
        }
      expect(states.size).toBe(2)
    }
  })

  it("does not accept a largest probability that is equal to the error", () => {
    // With the threshold 0, all of 5 cases improve with the largest probability 0.5^5 = 0.03125.
    const input = { ...valid, cases: 5, improved: 5, threshold: "0" }
    expect(decidePairedCases({ ...input, error_per_direction: "0.03125" })).toMatchObject({
      state: "withheld",
      reason: "too_few_cases",
      probability: 0.5 ** 5 + 1e-9,
      required_improved: [],
    })
    const accepted = decidePairedCases({ ...input, error_per_direction: "0.031251" })
    expect(accepted).toMatchObject({ state: "above", lower_limit: "0" })
  })

  it("gives no lower limit below -1 when the grid does not have -1", () => {
    const allWorse = { ...valid, improved: 0, worsened: 20, threshold: "0.0005" }
    expect(decidePairedCases(allWorse).lower_limit).toBe("-1")
  })

  // Each value is a closed form. The shared samples do not have these thresholds.
  it.each([
    // Each of the 10 cases gets worse with the probability 0.5: P(2 or fewer) = 56 / 1024.
    ["no varying case", { cases: 10, improved: 0, worsened: 2, threshold: "-0.5" }, 56 / 1024],
    // One case improves with 0.4, and the other 3 get worse with 0.2. The two ends of this range
    // give 0.1 or less.
    ["a truth inside a range", { cases: 4, improved: 1, worsened: 0, threshold: "-0.2" }, 0.2048],
    // The result without a change has the same statistic, sqrt(2.5), but not the same last digit.
    // Each of the 10 cases gets worse with the probability 0.2: P(0) = 0.8^10.
    ["equal statistics", { cases: 10, improved: 2, worsened: 1, threshold: "-0.2" }, 0.8 ** 10],
  ])("finds the largest probability with %s", (_name, change, largest) => {
    const { state, probability } = decidePairedCases({ ...valid, ...change })
    expect(state).toBe("withheld")
    expectClose(Number(probability), largest + 1e-9)
  })
})

describe("recorded outcomes", () => {
  it.each([
    ["pass", "missing", "worsened"],
    ["fail", "missing", "same"],
    ["missing", "pass", "same"],
    ["missing", "fail", "worsened"],
    ["missing", "missing", "worsened"],
    ["fail", "pass", "improved"],
    ["pass", "fail", "worsened"],
    ["pass", "pass", "same"],
    ["fail", "fail", "same"],
    ["agent_timeout", "pass", "improved"],
    ["pass", "agent_budget", "worsened"],
    ["agent_answer", "agent_build", "same"],
    // Each text that is not in the closed list is a missing outcome.
    ["agent_crash", "pass", "same"],
    ["PASS", "PASS", "worsened"],
  ])("counts a baseline %s and a candidate %s as %s", (baseline, candidate, change) => {
    const input = { ...plan, cases: 1, cases_independent: true }
    expect(decidePairedOutcomes({ ...input, outcomes: [{ baseline, candidate }] })).toMatchObject({
      improved: change === "improved" ? 1 : 0,
      worsened: change === "worsened" ? 1 : 0,
    })
  })

  it("exchanges the arms before it fills a missing outcome", () => {
    // The recorded arms have 14 worsened cases. The missing outcomes are against each question.
    const outcomes = expand([
      row("pass", "fail", 10),
      row("pass", "agent_timeout", 2),
      row("pass", "missing", 1),
      row("agent_answer", "pass", 1),
      row("fail", "fail", 15),
    ])
    const input = { ...plan, cases: 30, threshold: "0", cases_independent: true, outcomes }
    expect(decidePairedOutcomes(input)).toMatchObject({
      state: "withheld",
      improved: 1,
      worsened: 14,
    })
    const exchanged = decideExchangedOutcomes(input)
    const { outcomes: _outcomes, ...declared } = input
    // The missing candidate slot is now a baseline slot that counts as pass. The two arms of the
    // case with no record are missing for this question also.
    expect(exchanged).toStrictEqual(decidePairedCases({ ...declared, improved: 12, worsened: 2 }))
    expect(exchanged.state).toBe("above")
  })

  it("gives no second state for a result with no table", () => {
    const outcomes = expand([row("agent_build", "pass", 201)])
    const declared = { ...plan, cases: 201, outcomes }
    for (const [cases_independent, reason] of [
      [true, "too_many_cases"],
      [null, "independence_not_declared"],
    ] as const)
      expect(decidePairedOutcomes({ ...declared, cases_independent })).toMatchObject({
        state: "withheld",
        reason,
        improved: 201,
        failed_baseline_slots: 201,
        improved_with_failed_baseline_missing: 0,
        state_with_failed_baseline_missing: null,
        baseline_failure_notice: false,
      })
  })
})

describe("planning numbers", () => {
  it("gives a certain result for certain cases", () => {
    const none = { required_improved_without_worsened: 6, chance_of_above: 0 }
    expect(planPairedCases({ ...plan, improve: "0", worsen: "0" })).toStrictEqual(none)
    expect(planPairedCases({ ...plan, improve: "0", worsen: "1" })).toStrictEqual(none)
    expect(planPairedCases({ ...plan, improve: "1", worsen: "0" })).toStrictEqual({
      ...none,
      chance_of_above: 1,
    })
  })

  it("has no smallest count if no result is above", () => {
    const small = { ...plan, cases: 4, improve: "1", worsen: "0" }
    expect(planPairedCases(small)).toStrictEqual({
      required_improved_without_worsened: null,
      chance_of_above: 0,
    })
  })
})

function row(baseline: string, candidate: string, count: number): OutcomeRow {
  return { baseline, candidate, count }
}

function expand(rows: readonly OutcomeRow[]): readonly Outcome[] {
  return rows.flatMap(({ count, ...outcome }) => Array.from({ length: count }, () => outcome))
}

function calculated(decision: PairedCaseDecision) {
  const { statistic, probability, lower_limit, required_improved } = decision
  return { statistic, probability, lower_limit, required_improved }
}

function expectClose(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(TOLERANCE)
}

function refusal(calculate: () => unknown): unknown {
  try {
    calculate()
  } catch (error) {
    expect(error).toBeInstanceOf(MeasurementContractError)
    return error
  }
  throw new Error("The input was not refused")
}
