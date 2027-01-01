import { describe, expect, it } from "vitest"

import {
  AGENT_ANSWER_REJECTIONS,
  PlannedUnitDispositionV1Schema,
} from "../../src/measurement/observation-contracts.js"
import {
  plannedDisposition,
  unresolvedDisposition,
  verifierReasonOutcome,
} from "../../src/measurement/planned-disposition.js"

const DIGEST = `sha256:${"a".repeat(64)}`

describe("planned disposition of an unresolved outcome", () => {
  it.each([
    ["agent_build", "endpoint_failure"],
    ["unplanned_image", "missing"],
    ["abstained", "missing"],
  ])("preserves %s through the sealed disposition", (reason, kind) => {
    const routed = plannedDisposition({ kind: "unknown", reason }, DIGEST)
    expect(PlannedUnitDispositionV1Schema.parse(routed)).toMatchObject({ kind, reason })
  })
  it("only changes a wrong verdict when the input image was unplanned", () => {
    expect(plannedDisposition({ kind: "binary", value: true }, DIGEST, true)).toMatchObject({
      kind: "observed",
    })
    expect(plannedDisposition({ kind: "binary", value: false }, DIGEST, true)).toMatchObject({
      kind: "missing",
      reason: "unplanned_image",
    })
  })
  it.each(AGENT_ANSWER_REJECTIONS)(
    "routes the verifier's %s refusal to agent_answer and keeps it as the detail",
    (reason) => {
      const routed = verifierReasonOutcome(reason)
      expect(routed).toEqual({ reason: "agent_answer", detail: reason })

      const disposition = plannedDisposition({ kind: "indeterminate", ...routed }, DIGEST)
      expect(disposition).toEqual({
        schema: "goppi.planned_unit_disposition.v1",
        kind: "endpoint_failure",
        reason: "agent_answer",
        detail: reason,
        attempts: 1,
        source_receipt_digest: DIGEST,
      })
      expect(PlannedUnitDispositionV1Schema.parse(disposition)).toEqual(disposition)
    },
  )

  it("keeps the verifier's own failure as verifier_infra with its reason", () => {
    const routed = verifierReasonOutcome("companion_test_indeterminate")
    expect(routed).toEqual({ reason: "verifier_infra", detail: "companion_test_indeterminate" })

    expect(plannedDisposition({ kind: "indeterminate", ...routed }, DIGEST)).toEqual({
      schema: "goppi.planned_unit_disposition.v1",
      kind: "missing",
      reason: "verifier_infra",
      detail: "companion_test_indeterminate",
      attempts: 1,
      source_receipt_digest: DIGEST,
    })
  })

  it.each([
    "agent_timeout",
    "agent_budget",
    "agent_answer",
    "no_answer",
    "infra",
    "not_started",
    "expected 42, got 41",
    "x".repeat(10_000),
  ])("never lets a verifier route itself with the reason %s", (reason) => {
    const routed = verifierReasonOutcome(reason)
    expect(routed).toEqual({ reason: "verifier_infra", detail: "unrecognized_verifier_reason" })
    expect(plannedDisposition({ kind: "unknown", ...routed }, DIGEST)).toMatchObject({
      kind: "missing",
      reason: "verifier_infra",
      detail: "unrecognized_verifier_reason",
    })
  })

  it("does not attribute agent_answer without a detail from the closed set", () => {
    for (const detail of [undefined, "answer_suspicious", "companion_test_indeterminate"]) {
      expect(unresolvedDisposition("agent_answer", DIGEST, detail)).toEqual({
        schema: "goppi.planned_unit_disposition.v1",
        kind: "missing",
        reason: "verifier_infra",
        attempts: 1,
        source_receipt_digest: DIGEST,
      })
    }
    expect(unresolvedDisposition("agent_answer", DIGEST, "no_answer")).toMatchObject({
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "no_answer",
    })
    expect(unresolvedDisposition("agent_answer", DIGEST, "candidate_output_invalid")).toMatchObject(
      {
        kind: "endpoint_failure",
        reason: "agent_answer",
        detail: "candidate_output_invalid",
      },
    )
    expect(verifierReasonOutcome("candidate_output_invalid")).toEqual({
      reason: "verifier_infra",
      detail: "unrecognized_verifier_reason",
    })
  })

  it("keeps every disposition an earlier bundle already produced byte for byte", () => {
    // Evidence sealed before details existed carries none; its dispositions must not change,
    // or a sealed stage measured again would disagree with its own receipt.
    for (const reason of ["verifier_infra", "untyped verifier response"]) {
      expect(plannedDisposition({ kind: "indeterminate", reason }, DIGEST)).toEqual({
        schema: "goppi.planned_unit_disposition.v1",
        kind: "missing",
        reason: "verifier_infra",
        attempts: 1,
        source_receipt_digest: DIGEST,
      })
    }
    expect(plannedDisposition({ kind: "unknown", reason: "agent_budget" }, DIGEST)).toEqual({
      schema: "goppi.planned_unit_disposition.v1",
      kind: "endpoint_failure",
      reason: "agent_budget",
      attempts: 1,
      source_receipt_digest: DIGEST,
    })
    // An endpoint reason that carries a detail ignores it rather than inventing a shape.
    expect(
      plannedDisposition({ kind: "unknown", reason: "agent_timeout", detail: "no_answer" }, DIGEST),
    ).not.toHaveProperty("detail")
  })

  it("replaces an undocumented verifier_infra detail with the fixed token", () => {
    expect(unresolvedDisposition("verifier_infra", DIGEST, "vitest_crashed")).toMatchObject({
      kind: "missing",
      reason: "verifier_infra",
      detail: "unrecognized_verifier_reason",
    })
  })
})
