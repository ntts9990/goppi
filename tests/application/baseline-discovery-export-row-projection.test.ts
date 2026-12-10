import { describe, expect, it } from "vitest"

import {
  countBaselineRows,
  projectBaselineAnswer,
  projectBaselineAttempt,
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
