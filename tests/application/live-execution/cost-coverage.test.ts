import { describe, expect, it } from "vitest"

import {
  costText,
  summarizeCostCoverage,
  summarizeUnknownCostBudget,
  unknownCostBudgetLines,
} from "../../../src/application/live-execution/cost-coverage.js"

describe("reported cost coverage", () => {
  it("does not treat an unbilled verifier as missing when no verifier reports usage", () => {
    expect(
      summarizeCostCoverage([
        { operation: "runner", hasUsage: true, terminationReason: "completed", exitCode: 0 },
        { operation: "verifier", hasUsage: false, terminationReason: "completed", exitCode: 0 },
      ]),
    ).toMatchObject({ lowerBound: false, verifierAttempts: 1, verifierAttemptsWithUsage: 0 })
  })

  it("flags mixed verifier usage and admitted usage from an interrupted attempt", () => {
    expect(
      summarizeCostCoverage([
        { operation: "runner", hasUsage: true, terminationReason: "timeout", exitCode: 137 },
        { operation: "verifier", hasUsage: true, terminationReason: "completed", exitCode: 0 },
        { operation: "verifier", hasUsage: false, terminationReason: "completed", exitCode: 0 },
      ]),
    ).toEqual({
      runnerAttempts: 1,
      runnerAttemptsWithUsage: 1,
      verifierAttempts: 2,
      verifierAttemptsWithUsage: 1,
      partialUsageAttempts: 1,
      lowerBound: true,
    })
  })

  it("flags usage that a provider outage cut short, although Pi itself completed", () => {
    const attempt = {
      operation: "runner",
      hasUsage: true,
      terminationReason: "completed",
      exitCode: 0,
    }
    expect(summarizeCostCoverage([attempt])).toMatchObject({ lowerBound: false })
    expect(summarizeCostCoverage([{ ...attempt, providerOutage: true }])).toMatchObject({
      lowerBound: true,
      partialUsageAttempts: 1,
    })
  })

  it("flags one billed verifier among unbilled verifiers even when runners are covered", () => {
    expect(
      summarizeCostCoverage([
        { operation: "runner", hasUsage: true, terminationReason: "completed", exitCode: 0 },
        { operation: "verifier", hasUsage: true, terminationReason: "completed", exitCode: 0 },
        { operation: "verifier", hasUsage: false, terminationReason: "completed", exitCode: 0 },
      ]),
    ).toMatchObject({ lowerBound: true, partialUsageAttempts: 0 })
  })

  it("flags settled-message usage on a timed-out attempt even when every runner has usage", () => {
    expect(
      summarizeCostCoverage([
        { operation: "runner", hasUsage: true, terminationReason: "timeout", exitCode: 137 },
        { operation: "verifier", hasUsage: false, terminationReason: "completed", exitCode: 0 },
      ]),
    ).toMatchObject({
      runnerAttempts: 1,
      runnerAttemptsWithUsage: 1,
      verifierAttemptsWithUsage: 0,
      partialUsageAttempts: 1,
      lowerBound: true,
    })
  })
})

describe("a cost in human text", () => {
  it.each([
    [0.1 + 0.2, "$0.3"],
    [0.1 * 3 + 0.7 - 0.2, "$0.8"],
    [0.0000004, "$0.0000004"],
    [0.00225, "$0.00225"],
    [0, "$0"],
    [12_345_678.9, "$12345678.9"],
    [10_007_199_254_740_990, "$10007199254740990"],
    // More digits than the noise limit are real, so none of them is lost.
    [0.1234567890123456, "$0.1234567890123456"],
    [1.0000000000005, "$1.0000000000005"],
  ])("shows %d as %s", (usd, text) => {
    expect(costText(usd)).toBe(text)
  })

  it("removes the noise of a long sum and never shows a paid cost as 0", () => {
    const sum = Array.from({ length: 500 }, () => 0.0123).reduce((total, cost) => total + cost, 0)
    expect(String(sum)).not.toBe("6.15")
    expect(costText(sum)).toBe("$6.15")
    for (const usd of [Number.MIN_VALUE, 1e-99, 4e-7]) {
      expect(Number(costText(usd).slice(1))).toBe(usd)
    }
  })
})

describe("unknown-cost budget summary line", () => {
  it("omits the line when no session was counted at a calculated maximum", () => {
    expect(summarizeUnknownCostBudget(1, [{ kind: "transport_error" }])).toBeUndefined()
    expect(unknownCostBudgetLines(undefined)).toEqual([])
  })

  it("shows counted sessions with 'at most' and separates them from reported cost", () => {
    const one = summarizeUnknownCostBudget(1, [
      { kind: "open_request", at_most: { cost_usd: 0.0357075 } },
    ])
    expect(one).toEqual({
      unknown_cost_sessions: 1,
      sessions_counted_at_maximum: 1,
      budget_counted_maximum_usd: 0.0357075,
    })
    expect(unknownCostBudgetLines(one)).toEqual([
      "Unknown-cost sessions: 1 (budget counted at most $0.0357075; not included in reported cost).",
    ])

    const two = summarizeUnknownCostBudget(2, [
      { kind: "open_request", at_most: { cost_usd: 0.1 } },
      { kind: "open_request", at_most: { cost_usd: 0.2 } },
    ])
    expect(unknownCostBudgetLines(two)).toEqual([
      "Unknown-cost sessions: 2 (budget counted at most $0.3; not included in reported cost).",
    ])

    const mixed = summarizeUnknownCostBudget(3, [
      { kind: "open_request", at_most: { cost_usd: 0.05 } },
      { kind: "transport_error" },
    ])
    expect(unknownCostBudgetLines(mixed)).toEqual([
      "Unknown-cost sessions: 3 (1 counted against the budget at most $0.05; 2 without a calculated maximum; not included in reported cost).",
    ])
  })
})
