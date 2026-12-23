import { describe, expect, it } from "vitest"

import {
  countBaselineRows,
  projectBaselineAnswer,
  projectBaselineAttempt,
  projectBaselinePiUsage,
  reconcileBaselineCost,
} from "../../src/application/baseline-discovery/export-row-projection.js"

const privateAnswer = {
  manifest: { artifacts: { answer: { availability: "private_object" as const } } },
  artifacts: { answer: { text: "private-canary" } },
}
const digestOnlyAnswer = {
  manifest: { artifacts: { answer: { availability: "digest_only" as const } } },
  artifacts: {},
}

describe("baseline exchange row projection", () => {
  it("keeps an absent observation missing even when answers are requested", () => {
    const expected = { included: false, availability: "missing" }
    expect(projectBaselineAnswer(undefined, false)).toEqual(expected)
    expect(projectBaselineAnswer(undefined, true)).toEqual(expected)
  })

  it("omits a retained private answer by default and includes it only on request", () => {
    const omitted = projectBaselineAnswer(privateAnswer, false)
    expect(omitted).toEqual({ included: false, availability: "omitted_by_default" })
    expect(JSON.stringify(omitted)).not.toContain("private-canary")
    expect(projectBaselineAnswer(privateAnswer, true)).toEqual({
      included: true,
      availability: "included_private",
      value: privateAnswer.artifacts.answer,
    })
  })

  it("reports unretained answers without inventing a value or export permission", () => {
    expect(projectBaselineAnswer(digestOnlyAnswer, false)).toEqual({
      included: false,
      availability: "not_retained",
    })
    expect(() => projectBaselineAnswer(digestOnlyAnswer, true)).toThrowError(
      expect.objectContaining({ code: "BASELINE_EXCHANGE_ANSWER_UNAVAILABLE" }),
    )
  })

  it("distinguishes no attempt from a locally checked runner receipt", () => {
    expect(projectBaselineAttempt(undefined)).toEqual({
      status: "missing",
      attempt_id: null,
      request_digest: null,
      receipt_digest: null,
      termination_reason: null,
      duration_ms: null,
      local_receipt_content_digest_checked: false,
    })
    const runner = {
      attempt_id: "attempt-1",
      request_digest: `sha256:${"a".repeat(64)}`,
      content_digest: `sha256:${"b".repeat(64)}`,
      termination_reason: "completed",
      duration_ms: 12,
    }
    expect(projectBaselineAttempt({ runner })).toEqual({
      status: "available",
      attempt_id: runner.attempt_id,
      request_digest: runner.request_digest,
      receipt_digest: runner.content_digest,
      termination_reason: runner.termination_reason,
      duration_ms: runner.duration_ms,
      local_receipt_content_digest_checked: true,
    })
  })

  it("marks the usage of an attempt that Goppi ended early as a lower bound", () => {
    const runner = { profile: "pi_1_8_0", provider: "openai_compatible" } as const
    const runner_usage = {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      pi_reported_cost_usd: 0.1,
      cost_source: "user_declared_token_prices",
    } as const
    const usage = (termination_reason: string, exit_code: number | null) =>
      projectBaselinePiUsage(runner, {
        runner_usage,
        runner: { termination_reason, exit_code },
      })
    expect(usage("completed", 0)).toMatchObject({ status: "observed", lower_bound: false })
    expect(usage("timeout", null)).toMatchObject({ status: "partial", lower_bound: true })
  })

  it("gives the sum of the rows, which can be less only when an attempt has no row", () => {
    const refused = expect.objectContaining({ code: "BASELINE_EXCHANGE_SOURCE_INVALID" })
    // A reader compares the total with its own sum of the rows exactly, so the last digit counts.
    expect(reconcileBaselineCost(0.1 + 0.2, 0.3, true)).toBe(0.1 + 0.2)
    expect(reconcileBaselineCost(0, 0, true)).toBe(0)
    expect(reconcileBaselineCost(0.1, 0.3, false)).toBe(0.1)
    expect(() => reconcileBaselineCost(0.1, 0.3, true)).toThrowError(refused)
    for (const everyAttemptHasRow of [true, false])
      expect(() => reconcileBaselineCost(0.4, 0.3, everyAttemptHasRow)).toThrowError(refused)
  })

  it("counts only declared primary statuses and retains the planned denominator", () => {
    expect(
      countBaselineRows([
        { outcome: { primary_status: "observed_true" } },
        { outcome: { primary_status: "observed_false" } },
        { outcome: { primary_status: "missing" } },
        { outcome: { primary_status: "missing" } },
      ]),
    ).toEqual({ planned: 4, observed_true: 1, observed_false: 1, missing: 2 })
  })
})
