import { describe, expect, it } from "vitest"

import { summarizeCostCoverage } from "../../../src/application/live-execution/cost-coverage.js"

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
