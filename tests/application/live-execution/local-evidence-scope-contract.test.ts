import { describe, expect, it } from "vitest"

import { LocalEvidenceScopeSchema } from "../../../src/application/live-execution/local-evidence-scope-contract.js"

const digest = (character: string) => `sha256:${character.repeat(64)}`

const subject = {
  run_id: digest("a"),
  reservation_digest: digest("b"),
  cycle_digest: digest("c"),
  result_payload_digest: digest("d"),
}

const checked = {
  stage: "same_batch",
  artifact_digest: digest("e"),
  source_binding: "checked",
  evidence_kind: "isolated_json_comparison",
  coverage: { status: "measured", unit: "case_arm_repeat", planned: 2, checked: 2 },
  scorer_attempt_separation: "distinct_docker_attempts_observed",
  reason_codes: [],
}

const common = {
  schema: "goppi.local_evidence_scope.v1",
  subject,
  producer_origin: "not_established",
  limits: {
    verifier_validity: "not_established",
    statistical_independence: "not_established",
    operator_independence: "not_established",
    container_identity_separation: "not_compared",
  },
}

describe("local evidence scope contract", () => {
  it("accepts only a fully covered checked source bound to an authenticated local result", () => {
    expect(
      LocalEvidenceScopeSchema.parse({
        ...common,
        result_authentication: "checked",
        stages: [checked],
      }).stages[0],
    ).toEqual(checked)

    for (const altered of [
      { result_authentication: "not_checked" },
      { stages: [{ ...checked, coverage: { ...checked.coverage, checked: 1 } }] },
      { stages: [{ ...checked, evidence_kind: undefined }] },
      { stages: [{ ...checked, scorer_attempt_separation: "not_established" }] },
      { stages: [{ ...checked, reason_codes: ["incomplete_scored_source"] }] },
    ]) {
      expect(() =>
        LocalEvidenceScopeSchema.parse({
          ...common,
          result_authentication: "checked",
          stages: [checked],
          ...altered,
        }),
      ).toThrow()
    }
  })

  it("does not turn incomplete or uncaptured sources into a positive method claim", () => {
    const unavailable = {
      stage: "held_in",
      artifact_digest: digest("f"),
      source_binding: "unavailable",
      coverage: { status: "measured", unit: "case_arm_repeat", planned: 2, checked: 1 },
      scorer_attempt_separation: "not_established",
      reason_codes: ["incomplete_scored_source"],
    }
    expect(
      LocalEvidenceScopeSchema.parse({
        ...common,
        result_authentication: "checked",
        stages: [unavailable],
      }).stages[0],
    ).toEqual(unavailable)
    expect(() =>
      LocalEvidenceScopeSchema.parse({
        ...common,
        result_authentication: "checked",
        stages: [{ ...unavailable, evidence_kind: "isolated_json_comparison" }],
      }),
    ).toThrow()
    expect(
      LocalEvidenceScopeSchema.parse({
        ...common,
        result_authentication: "not_checked",
        stages: [
          {
            stage: "held_out",
            artifact_digest: digest("f"),
            source_binding: "not_captured",
            coverage: { status: "not_measured", unit: "case_arm_repeat" },
            scorer_attempt_separation: "not_established",
            reason_codes: ["closed_stage"],
          },
        ],
      }).stages[0]?.coverage.status,
    ).toBe("not_measured")
    expect(() =>
      LocalEvidenceScopeSchema.parse({
        ...common,
        result_authentication: "checked",
        stages: [checked, checked],
      }),
    ).toThrow()
    expect(() =>
      LocalEvidenceScopeSchema.parse({
        ...common,
        result_authentication: "checked",
        stages: [checked],
        independent: true,
      }),
    ).toThrow()
  })
})
