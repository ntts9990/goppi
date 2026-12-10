import { describe, expect, it } from "vitest"
import { aggregateCaseTraces } from "../../../src/application/live-execution/observation.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import { preparedCaseFixture } from "./evaluation-checkpoint-fixtures.js"

describe("arm trace aggregation", () => {
  it("preserves the existing one- and two-case bytes and source order", () => {
    const first = preparedCaseFixture({ case_id: "case-001" }).trace
    const second = preparedCaseFixture({ case_id: "case-002" }).trace
    expect(calculateTraceDigest(aggregateCaseTraces([first]))).toBe(
      "sha256:5ce05e6804e24ebd03872294e7c8c5593fa50d6e27cd4b19e746e4c50532c42a",
    )
    expect(calculateTraceDigest(aggregateCaseTraces([first, second]))).toBe(
      "sha256:23560fecde411e7410e26c0e8fb9b95b290ecda4406f9ef74fd087d64eb149ad",
    )
    expect(calculateTraceDigest(aggregateCaseTraces([second, first]))).toBe(
      "sha256:306fa9a261677bc1c2150d54a4bcef78bcbe0f06eb1aa559a1e20a96b49cc64f",
    )
  })
})
