import { describe, expect, it } from "vitest"

import { PAIRED_MAX_ROWS } from "../../src/application/paired-run-exchange.js"
import {
  COMPARISON_EXCHANGE_MAX_ROWS,
  plannedExchangeRowCount,
  validateComparisonPlanLock,
} from "../../src/measurement/comparison-question-plan-lock.js"

import {
  COMPARISON_POLICY_SCHEMA_V2,
  COMPARISON_POLICY_SCHEMA_V3,
  checkGoppiDocumentVersion,
} from "../../src/measurement/document-version.js"

function cases(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({ case: `${prefix}-${index}` }))
}

function basePlan(
  counts: Readonly<{ heldIn: number; heldOut: number }> = { heldIn: 30, heldOut: 30 },
  claims: Readonly<{ heldIn: readonly string[]; heldOut: readonly string[] }> = {
    heldIn: [],
    heldOut: [],
  },
) {
  return {
    third_arm: false,
    has_groups: false,
    independence_declared: true,
    stages: {
      held_in: { cases: cases("hi", counts.heldIn), required_claims: claims.heldIn },
      held_out: { cases: cases("ho", counts.heldOut), required_claims: claims.heldOut },
    },
  }
}

describe("validateComparisonPlanLock", () => {
  it("matches the paired exchange writer row ceiling", () => {
    expect(COMPARISON_EXCHANGE_MAX_ROWS).toBe(PAIRED_MAX_ROWS)
  })

  it("checks document version before malformed fields or refusal table entries", () => {
    const v1 = validateComparisonPlanLock({
      policy_schema: "goppi.measurement_policy.v1",
      policy_fields: null,
      plan: null,
      repeats: -5,
    })
    expect(v1.kind).toBe("refused")
    if (v1.kind === "refused") expect(v1.code).toBe("VERSION_NOT_READ")

    const v2WithoutGate = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V2,
      policy_fields: null,
      plan: null,
      repeats: 1,
    })
    expect(v2WithoutGate.kind).toBe("refused")
    if (v2WithoutGate.kind === "refused")
      expect(v2WithoutGate.code).toBe("VERSION_ONLY_FOR_THE_GATE")

    const v2ForGate = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V2,
      stated_for_the_gate: true,
      repeats: 1,
    })
    expect(v2ForGate).toEqual({
      kind: "gate_legacy_v2",
      policy_schema: COMPARISON_POLICY_SCHEMA_V2,
    })

    const nonPolicyVersion = validateComparisonPlanLock({
      policy_schema: "goppi.local_run_view.v6",
      policy_fields: {},
      plan: basePlan(),
      repeats: 1,
    })
    expect(nonPolicyVersion.kind).toBe("refused")
    if (nonPolicyVersion.kind === "refused") expect(nonPolicyVersion.code).toBe("VERSION_NOT_READ")
  })

  it("materializes only spec-defined producer defaults for improvement and non_regression", () => {
    const improvement = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "improvement",
        improvement_threshold: "0.05",
        maximum_case_drop_rate: "0.1",
      },
      plan: basePlan(
        { heldIn: 30, heldOut: 30 },
        { heldIn: ["target_improvement", "data_completeness"], heldOut: [] },
      ),
      repeats: 2,
    })
    expect(improvement).toEqual({
      kind: "locked",
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      locked_policy: {
        one_means: "pass",
        question: "improvement",
        error_per_direction: "0.05",
        improvement_threshold: "0.05",
        missing_outcomes: "count_against_candidate",
        minimum_pairs: 1,
        maximum_case_drop_rate: "0.1",
      },
      screen_requires: ["target_improvement", "data_completeness"],
      notices: [],
      planned_exchange_rows: (30 + 30 + 30) * 2 * 2,
    })

    const nonRegression = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
        margin: "0.2",
      },
      plan: basePlan({ heldIn: 14, heldOut: 14 }),
      repeats: 1,
    })
    expect(nonRegression).toEqual({
      kind: "locked",
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      locked_policy: {
        one_means: "pass",
        question: "non_regression",
        error_per_direction: "0.05",
        improvement_threshold: "0.05",
        margin: "0.2",
        missing_outcomes: "count_against_candidate",
      },
      screen_requires: [],
      notices: ["not_worse_not_reachable"],
      planned_exchange_rows: (14 + 14 + 14) * 1 * 2,
    })
    if (nonRegression.kind === "locked") {
      expect(Object.hasOwn(nonRegression.locked_policy, "minimum_pairs")).toBe(false)
      expect(Object.hasOwn(nonRegression.locked_policy, "maximum_case_drop_rate")).toBe(false)
    }
  })

  it("never overwrites explicit null with a default and never defaults non-defaultable fields", () => {
    for (const field of ["error_per_direction", "missing_outcomes", "minimum_pairs"] as const) {
      const refused = validateComparisonPlanLock({
        policy_schema: COMPARISON_POLICY_SCHEMA_V3,
        policy_fields: {
          one_means: "pass",
          question: "improvement",
          improvement_threshold: "0.05",
          [field]: null,
        },
        plan: basePlan(),
        repeats: 1,
      })
      expect(refused.kind).toBe("refused")
      if (refused.kind === "refused") expect(refused.code).toBe("RECORD_FORM_INVALID")
    }

    const noOneMeans = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: { question: "improvement", improvement_threshold: "0.05" },
      plan: basePlan(),
      repeats: 1,
    })
    expect(noOneMeans.kind).toBe("refused")
    if (noOneMeans.kind === "refused") expect(noOneMeans.code).toBe("OUTCOME_MEANING_REQUIRED")

    const noMargin = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
      },
      plan: basePlan(),
      repeats: 1,
    })
    expect(noMargin.kind).toBe("refused")
    if (noMargin.kind === "refused") expect(noMargin.code).toBe("MARGIN_REQUIRED")
  })

  it("accepts 201 single cases via the group rule (no 200-case size refusal)", () => {
    const locked = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
        margin: "0.2",
      },
      plan: basePlan({ heldIn: 201, heldOut: 201 }),
      repeats: 1,
    })
    expect(locked.kind).toBe("locked")
    if (locked.kind === "locked") {
      expect(locked.notices).toEqual([])
      expect(locked.planned_exchange_rows).toBe((201 + 201 + 201) * 1 * 2)
    }
  })

  it("enforces the 10,000-row exchange ceiling at exact boundaries before spend", () => {
    const runWith = (casesPerStage: number, repeats: number) =>
      validateComparisonPlanLock({
        policy_schema: COMPARISON_POLICY_SCHEMA_V3,
        policy_fields: {
          one_means: "pass",
          question: "improvement",
          improvement_threshold: "0.05",
        },
        plan: basePlan({ heldIn: casesPerStage, heldOut: casesPerStage }),
        repeats,
      })

    // Equal stages allow 555 cases at 3 repeats (9,990 rows), 166 at 10 repeats (9,960 rows).
    const ok3 = runWith(555, 3)
    expect(ok3.kind).toBe("locked")
    if (ok3.kind === "locked") expect(ok3.planned_exchange_rows).toBe(9_990)

    const over3 = runWith(556, 3)
    expect(over3).toEqual({
      kind: "refused",
      code: "EXCHANGE_ROW_LIMIT_EXCEEDED",
      message: expect.stringContaining("10008"),
    })

    const ok10 = runWith(166, 10)
    expect(ok10.kind).toBe("locked")
    if (ok10.kind === "locked") expect(ok10.planned_exchange_rows).toBe(9_960)

    const over10 = runWith(167, 10)
    expect(over10).toEqual({
      kind: "refused",
      code: "EXCHANGE_ROW_LIMIT_EXCEEDED",
      message: expect.stringContaining("10020"),
    })

    // Exact 10,000 rows passes; 10,002 refuses.
    const exact = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: { one_means: "pass", question: "improvement", improvement_threshold: "0.05" },
      plan: basePlan({ heldIn: 1000, heldOut: 3000 }),
      repeats: 1,
    })
    expect(exact.kind).toBe("locked")
    if (exact.kind === "locked") expect(exact.planned_exchange_rows).toBe(10_000)

    const exactPlusTwo = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: { one_means: "pass", question: "improvement", improvement_threshold: "0.05" },
      plan: basePlan({ heldIn: 1000, heldOut: 3001 }),
      repeats: 1,
    })
    expect(exactPlusTwo.kind).toBe("refused")
    if (exactPlusTwo.kind === "refused")
      expect(exactPlusTwo.code).toBe("EXCHANGE_ROW_LIMIT_EXCEEDED")
  })

  it("keeps comparison-question spec refusals ahead of the exchange row limit and non-range repeats errors", () => {
    const specBeatsRowLimit = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
        margin: "0.3",
      },
      plan: basePlan({ heldIn: 556, heldOut: 556 }),
      repeats: 3,
    })
    expect(specBeatsRowLimit.kind).toBe("refused")
    if (specBeatsRowLimit.kind === "refused")
      expect(specBeatsRowLimit.code).toBe("MARGIN_TOO_LARGE")

    const specBeatsFractionalRepeats = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
        margin: "0.3",
      },
      plan: basePlan(),
      repeats: 1.5,
    })
    expect(specBeatsFractionalRepeats.kind).toBe("refused")
    if (specBeatsFractionalRepeats.kind === "refused") {
      expect(specBeatsFractionalRepeats.code).toBe("MARGIN_TOO_LARGE")
    }

    // Large numbers outside JSON safe integer range fail form check before the refusal table.
    const unsafeNumberRepeats = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
        margin: "0.3",
      },
      plan: basePlan(),
      repeats: Number.MAX_SAFE_INTEGER + 2,
    })
    expect(unsafeNumberRepeats.kind).toBe("refused")
    if (unsafeNumberRepeats.kind === "refused") {
      expect(unsafeNumberRepeats.code).toBe("RECORD_FORM_INVALID")
    }
  })

  it("refuses smuggled source overrides, duplicate keys, __proto__, unknown policy fields, and bad repeats", () => {
    const externalOverride = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: { one_means: "pass", question: "improvement", improvement_threshold: "0.05" },
      plan: { ...basePlan(), source: "external" },
      repeats: 1,
    })
    expect(externalOverride.kind).toBe("refused")
    if (externalOverride.kind === "refused")
      expect(externalOverride.code).toBe("RECORD_FORM_INVALID")

    const duplicateKey = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: { one_means: "pass", question: "improvement", improvement_threshold: "0.05" },
      plan: { ...basePlan(), question: "non_regression" },
      repeats: 1,
    })
    expect(duplicateKey.kind).toBe("refused")
    if (duplicateKey.kind === "refused") expect(duplicateKey.code).toBe("RECORD_FORM_INVALID")

    const protoPlan = JSON.parse(
      '{"__proto__":{"polluted":true},"third_arm":false,"has_groups":false,"independence_declared":true}',
    ) as Record<string, unknown>
    const protoRefused = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: { one_means: "pass", question: "improvement", improvement_threshold: "0.05" },
      plan: protoPlan,
      repeats: 1,
    })
    expect(protoRefused.kind).toBe("refused")
    if (protoRefused.kind === "refused") expect(protoRefused.code).toBe("RECORD_FORM_INVALID")

    const smuggledScreenRequires = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "improvement",
        improvement_threshold: "0.05",
        screen_requires: ["target_improvement"],
      },
      plan: basePlan(),
      repeats: 1,
    })
    expect(smuggledScreenRequires.kind).toBe("refused")
    if (smuggledScreenRequires.kind === "refused") {
      expect(smuggledScreenRequires.code).toBe("RECORD_FORM_INVALID")
    }

    for (const badRepeats of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      const bad = validateComparisonPlanLock({
        policy_schema: COMPARISON_POLICY_SCHEMA_V3,
        policy_fields: {
          one_means: "pass",
          question: "improvement",
          improvement_threshold: "0.05",
        },
        plan: basePlan(),
        repeats: badRepeats,
      })
      expect(bad.kind).toBe("refused")
      if (bad.kind === "refused") expect(bad.code).toBe("RECORD_FORM_INVALID")
    }

    // Misplaced stages in policy_fields or policy fields in plan must refuse cleanly, never crash.
    const stagesInPolicy = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "improvement",
        improvement_threshold: "0.05",
        stages: basePlan().stages,
      },
      plan: { third_arm: false, has_groups: false, independence_declared: true },
      repeats: 1,
    })
    expect(stagesInPolicy.kind).toBe("refused")
    if (stagesInPolicy.kind === "refused") expect(stagesInPolicy.code).toBe("RECORD_FORM_INVALID")

    const questionInPlan = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: { one_means: "pass", improvement_threshold: "0.05" },
      plan: { ...basePlan(), question: "improvement" },
      repeats: 1,
    })
    expect(questionInPlan.kind).toBe("refused")
    if (questionInPlan.kind === "refused") expect(questionInPlan.code).toBe("RECORD_FORM_INVALID")
  })

  it("refuses DECLINE_NOT_REACHABLE at the exact case boundary and marks margin 0 with not_worse_not_reachable", () => {
    // At d = 0.05 and alpha = 0.05, 4 cases cannot confirm a decline; 5 cases can (with not_worse_not_reachable).
    const tooSmall = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
        margin: "0.2",
      },
      plan: basePlan({ heldIn: 4, heldOut: 4 }),
      repeats: 1,
    })
    expect(tooSmall.kind).toBe("refused")
    if (tooSmall.kind === "refused") expect(tooSmall.code).toBe("DECLINE_NOT_REACHABLE")

    const smallestReachable = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
        margin: "0.2",
      },
      plan: basePlan({ heldIn: 5, heldOut: 5 }),
      repeats: 1,
    })
    expect(smallestReachable.kind).toBe("locked")
    if (smallestReachable.kind === "locked") {
      expect(smallestReachable.notices).toEqual(["not_worse_not_reachable"])
    }

    const zeroMargin = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "non_regression",
        improvement_threshold: "0.05",
        margin: "0",
      },
      plan: basePlan({ heldIn: 30, heldOut: 30 }),
      repeats: 1,
    })
    expect(zeroMargin.kind).toBe("locked")
    if (zeroMargin.kind === "locked") {
      expect(zeroMargin.notices).toEqual(["not_worse_not_reachable"])
    }
  })

  it("ignores same_batch in comparison rules while counting explicit same_batch_cases in exchange rows", () => {
    const withSameBatch = validateComparisonPlanLock({
      policy_schema: COMPARISON_POLICY_SCHEMA_V3,
      policy_fields: {
        one_means: "pass",
        question: "improvement",
        improvement_threshold: "0.05",
      },
      plan: {
        ...basePlan({ heldIn: 30, heldOut: 30 }),
        stages: {
          ...basePlan({ heldIn: 30, heldOut: 30 }).stages,
          same_batch: { arbitrary: 1e30 },
        },
      },
      repeats: 2,
      same_batch_cases: 10,
    })
    expect(withSameBatch.kind).toBe("locked")
    if (withSameBatch.kind === "locked") {
      expect(withSameBatch.planned_exchange_rows).toBe((10 + 30 + 30) * 2 * 2)
    }
  })

  it("requires strict boolean true for gate flags", () => {
    const stringFlag = checkGoppiDocumentVersion({
      version: COMPARISON_POLICY_SCHEMA_V2,
      action: "lock",
      stated_for_the_gate: "true" as unknown as boolean,
    })
    expect(stringFlag.kind).toBe("refused")
    if (stringFlag.kind === "refused") expect(stringFlag.code).toBe("VERSION_ONLY_FOR_THE_GATE")
  })

  it("handles safe-integer overflow cleanly in plannedExchangeRowCount", () => {
    expect(
      plannedExchangeRowCount({
        sameBatchCases: 555,
        heldInCases: 555,
        heldOutCases: 555,
        repeats: 3,
      }),
    ).toBe(9_990)
    expect(
      plannedExchangeRowCount({
        sameBatchCases: Number.MAX_SAFE_INTEGER,
        heldInCases: 1,
        heldOutCases: 1,
        repeats: 2,
      }),
    ).toBeNull()
  })
})
