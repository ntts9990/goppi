import { describe, expect, it } from "vitest"
import { unresolvedDisposition } from "../../src/measurement/planned-disposition.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { renderReviewReport } from "../../src/report/render.js"
import { createProviderFixture } from "../measurement/fixed-horizon-fixtures.js"
import { accounting, missingnessSensitivity } from "./render-fixture-primitives.js"
import { evaluated } from "./render-fixture-stages.js"
import { fixture, fixtureWithEvaluatedStages } from "./render-fixtures.js"

describe("renderReviewReport count accounting", () => {
  it("keeps a six-pair flow at five or four when two missing arms share or split a pair", () => {
    const source = createProviderFixture({
      pairs: Array.from({ length: 6 }, () => [true, true] as const),
      minimumPairs: 1,
    })
    for (const split of [false, true]) {
      const observations = source.request.input.observations.map((observation) =>
        (observation.case_id === "case-000" && observation.variant === "baseline") ||
        (observation.case_id === (split ? "case-001" : "case-000") &&
          observation.variant === "candidate")
          ? {
              ...observation,
              outcome: unresolvedDisposition("agent_transport", observation.condition_digest),
            }
          : observation,
      )
      const result = measureStableBinary({
        ...source,
        request: { ...source.request, input: { ...source.request.input, observations } },
      })
      const rendered = renderReviewReport(
        fixtureWithEvaluatedStages([
          evaluated("held_out", "screened", false, {
            observations: result.observations,
            accounting: result.accounting,
            missingnessSensitivity: result.missingness_sensitivity,
          }),
        ]),
      )
      const complete = split ? 4 : 5
      expect(rendered.report.counts.primary_complete_pairs).toBe(complete)
      expect(rendered.markdown).toContain(
        `| held_out | 6 | not measured | not measured | ${complete} |`,
      )
      expect(rendered.markdown).toContain("Analyzed pairs |")
      expect(rendered.markdown).toContain("infra 2")
    }
  })

  it("projects in-memory one-arm missingness and opposite-arm endpoint failure through measurement and report", () => {
    const source = createProviderFixture({
      pairs: Array.from({ length: 4 }, () => [true, true] as const),
      minimumPairs: 1,
    })
    const observations = source.request.input.observations.map((observation) => {
      if (observation.case_id === "case-000" && observation.variant === "candidate") {
        return {
          ...observation,
          outcome: unresolvedDisposition("agent_transport", observation.condition_digest),
        }
      }
      if (observation.case_id === "case-001" && observation.variant === "baseline") {
        return {
          ...observation,
          outcome: unresolvedDisposition("agent_answer", observation.condition_digest, "no_answer"),
        }
      }
      return observation
    })
    const result = measureStableBinary({
      ...source,
      request: {
        ...source.request,
        input: { ...source.request.input, observations },
        policy: {
          ...source.request.policy,
          completeness: { maximum_case_drop_rate: 0.2 },
        },
      },
    })

    expect(result.accounting).toMatchObject({
      planned_primary_pairs: 4,
      primary_complete_pairs: 3,
      variant_attempts: 8,
      missing_units: { total: 1, baseline: 0, candidate: 1, by_reason: { infra: 1 } },
      endpoint_failures: { total: 1, baseline: 1, candidate: 0, by_reason: { agent_answer: 1 } },
    })
    expect(result.missingness_sensitivity).toMatchObject({
      planned_cases: 4,
      complete_cases: 3,
      missingness: { baseline_missing: 0, candidate_missing: 1, arm_missing_rate_difference: 0.25 },
      confirmation_eligible: false,
    })
    expect(result.missingness_sensitivity.reasons).toContain(
      "arm_missing_rate_difference_exceeds_limit",
    )
    const rendered = renderReviewReport(
      fixtureWithEvaluatedStages([
        evaluated("held_out", "screened", false, {
          observations: result.observations,
          accounting: result.accounting,
          missingnessSensitivity: result.missingness_sensitivity,
        }),
      ]),
    )
    expect(rendered.report.counts).toMatchObject({
      planned_primary_pairs: 4,
      primary_complete_pairs: 3,
      unique_cases: { status: "measured", value: 4 },
      variant_attempts: { status: "measured", value: 8 },
      missing_units: result.accounting.missing_units,
      endpoint_failures: result.accounting.endpoint_failures,
    })
    expect(rendered.report.missingness_sensitivity.entries[0]?.result).toEqual(
      result.missingness_sensitivity,
    )
    expect(rendered.markdown).toContain("Missing units: 1 (baseline 0, candidate 1)")
    expect(rendered.markdown).toContain("endpoint failures: 1 (baseline 1, candidate 0)")
    expect(rendered.markdown).toContain(
      "arm missing-rate difference 0.25; confirmation eligible false",
    )
    expect(rendered.markdown).toContain("arm_missing_rate_difference_exceeds_limit")
  })

  it("refuses report fixtures that confuse all-repeat missing units with primary missingness", () => {
    const repeatedAccounting = accounting({
      unique_cases: 2,
      planned_primary_pairs: 2,
      primary_complete_pairs: 2,
      all_complete_pairs: 3,
      variant_attempts: 8,
      missing_units: {
        total: 1,
        baseline: 0,
        candidate: 1,
        by_reason: { infra: 1, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
      },
    })

    expect(() => missingnessSensitivity(repeatedAccounting)).toThrow(
      "report fixture primary missingness is incoherent",
    )
    expect(() =>
      missingnessSensitivity(repeatedAccounting, { baseline: 0, candidate: 0 }),
    ).not.toThrow()
  })

  it("distinguishes all-failure and all-success ties in stage-scoped paired accounting", () => {
    // Given
    const allFailure = missingnessSensitivity(accounting())
    const allSuccess = missingnessSensitivity(accounting())
    const request = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, {
        missingnessSensitivity: {
          ...allFailure,
          counts: {
            complete_case: { fail_fail: 4, fail_pass: 0, pass_fail: 0, pass_pass: 0 },
            candidate_worst_baseline_best: {
              fail_fail: 4,
              fail_pass: 0,
              pass_fail: 0,
              pass_pass: 0,
            },
            candidate_best_baseline_worst: {
              fail_fail: 4,
              fail_pass: 0,
              pass_fail: 0,
              pass_pass: 0,
            },
          },
        },
      }),
      evaluated("held_in", "screened", false, {
        missingnessSensitivity: {
          ...allSuccess,
          counts: {
            complete_case: { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 4 },
            candidate_worst_baseline_best: {
              fail_fail: 0,
              fail_pass: 0,
              pass_fail: 0,
              pass_pass: 4,
            },
            candidate_best_baseline_worst: {
              fail_fail: 0,
              fail_pass: 0,
              pass_fail: 0,
              pass_pass: 4,
            },
          },
        },
      }),
    ])

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.markdown).toContain("### Recorded paired binary counts")
    expect(rendered.markdown).toContain(
      "- same_batch: complete primary 4/4; baseline successes 0/4; candidate successes 0/4; observed candidate-minus-baseline difference 0/4",
    )
    expect(rendered.markdown).toContain(
      "- held_in: complete primary 4/4; baseline successes 4/4; candidate successes 4/4; observed candidate-minus-baseline difference 0/4",
    )
    expect(rendered.markdown).toContain("Experimental status: **experimental_advisory**")
  })

  it("labels complete-case and extreme-imputation denominators without calling the range an interval", () => {
    // Given
    const partialAccounting = accounting({
      unique_cases: 100,
      planned_primary_pairs: 100,
      primary_complete_pairs: 20,
      all_complete_pairs: 20,
      variant_attempts: 40,
      missing_units: {
        total: 160,
        baseline: 80,
        candidate: 80,
        by_reason: { infra: 0, verifier_infra: 0, exhausted_retries: 0, not_started: 160 },
      },
    })
    const partial = missingnessSensitivity(partialAccounting)
    const request = fixtureWithEvaluatedStages([
      evaluated("held_in", "screened", false, {
        accounting: partialAccounting,
        missingnessSensitivity: {
          ...partial,
          complete_cases: 20,
          planned_cases: 100,
          counts: {
            complete_case: { fail_fail: 0, fail_pass: 20, pass_fail: 0, pass_pass: 0 },
            candidate_worst_baseline_best: {
              fail_fail: 0,
              fail_pass: 20,
              pass_fail: 80,
              pass_pass: 0,
            },
            candidate_best_baseline_worst: {
              fail_fail: 0,
              fail_pass: 100,
              pass_fail: 0,
              pass_pass: 0,
            },
          },
          worst_case_interval: { estimate: -0.6, level: 0.9, low: -1, high: 1 },
        },
      }),
    ])

    // When
    const rendered = renderReviewReport(request)
    const accountingLine = rendered.markdown
      .split("\n")
      .find((line) => line.startsWith("- held_in: complete primary"))

    // Then
    expect(accountingLine).toBe(
      "- held_in: complete primary 20/100; baseline successes 0/20; candidate successes 20/20; observed candidate-minus-baseline difference 20/20; both failed 0; both passed 0; fail to pass 20; pass to fail 0; descriptive extreme-imputation difference range -60/100 to 100/100 across planned primary cases",
    )
    expect(accountingLine).not.toContain("interval")
    expect(rendered.report.missingness_sensitivity.entries[0]?.result.counts).toEqual({
      complete_case: { fail_fail: 0, fail_pass: 20, pass_fail: 0, pass_pass: 0 },
      candidate_worst_baseline_best: {
        fail_fail: 0,
        fail_pass: 20,
        pass_fail: 80,
        pass_pass: 0,
      },
      candidate_best_baseline_worst: {
        fail_fail: 0,
        fail_pass: 100,
        pass_fail: 0,
        pass_pass: 0,
      },
    })
  })

  it("renders zero complete-pair rates as unavailable while retaining planned-case extremes", () => {
    // Given
    const noCompleteAccounting = accounting({
      primary_complete_pairs: 0,
      all_complete_pairs: 0,
      variant_attempts: 0,
      missing_units: {
        total: 8,
        baseline: 4,
        candidate: 4,
        by_reason: { infra: 0, verifier_infra: 0, exhausted_retries: 0, not_started: 8 },
      },
    })
    const noComplete = missingnessSensitivity(noCompleteAccounting)
    const request = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, {
        accounting: noCompleteAccounting,
        missingnessSensitivity: {
          ...noComplete,
          complete_cases: 0,
          counts: {
            complete_case: { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 0 },
            candidate_worst_baseline_best: {
              fail_fail: 0,
              fail_pass: 0,
              pass_fail: 4,
              pass_pass: 0,
            },
            candidate_best_baseline_worst: {
              fail_fail: 0,
              fail_pass: 4,
              pass_fail: 0,
              pass_pass: 0,
            },
          },
        },
      }),
    ])

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.markdown).toContain(
      "- same_batch: complete primary 0/4; baseline successes unavailable (0 complete primary pairs); candidate successes unavailable (0 complete primary pairs); observed candidate-minus-baseline difference unavailable (0 complete primary pairs); descriptive extreme-imputation difference range -4/4 to 4/4 across planned primary cases",
    )
    expect(rendered.markdown).not.toContain("baseline successes 0/0")
  })

  it("renders a zero planned-case extreme range as unavailable", () => {
    // Given
    const emptyAccounting = accounting({
      unique_cases: 0,
      planned_primary_pairs: 0,
      primary_complete_pairs: 0,
      all_complete_pairs: 0,
      variant_attempts: 0,
    })
    const request = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, {
        accounting: emptyAccounting,
        missingnessSensitivity: missingnessSensitivity(emptyAccounting),
      }),
    ])

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.markdown).toContain(
      "- same_batch: complete primary 0/0; baseline successes unavailable (0 complete primary pairs); candidate successes unavailable (0 complete primary pairs); observed candidate-minus-baseline difference unavailable (0 complete primary pairs); descriptive extreme-imputation difference range unavailable (0 planned primary cases)",
    )
  })
  it("counts k=2 repeats as stage units without doubling unique cases or primary pairs", () => {
    // Given
    const request = fixtureWithEvaluatedStages(
      [
        evaluated("held_out", "confirmed", false, {
          observations: { tasks: 3, runs_per_task: 2, paired: 3, missing: 0 },
          accounting: accounting({
            unique_cases: 3,
            planned_primary_pairs: 3,
            primary_complete_pairs: 3,
            all_complete_pairs: 6,
            variant_attempts: 12,
          }),
        }),
      ],
      "confirmed",
    )

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.report.counts).toMatchObject({
      stage_case_units: 3,
      unique_cases: { status: "measured", value: 3 },
      planned_primary_pairs: 3,
      primary_complete_pairs: 3,
      all_complete_pairs: 6,
      variant_attempts: { status: "measured", value: 12 },
    })
  })

  it("does not fabricate a run-level attempt total when one stage cannot measure attempts", () => {
    // Given
    const request = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, {
        accounting: accounting({ variant_attempts: 8 }),
      }),
      evaluated("held_in", "screened", false, {
        accounting: accounting({ variant_attempts: null }),
      }),
    ])

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.report.counts.variant_attempts).toEqual({
      status: "not_measured",
      limitation: "one or more evaluated stages did not measure variant attempts",
    })
    expect(rendered.markdown).toContain("variant attempts: not measured")
  })

  it("reports partial missingness by arm and reason without treating it as an endpoint failure", () => {
    // Given
    const request = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, {
        accounting: accounting({
          unique_cases: 4,
          planned_primary_pairs: 4,
          primary_complete_pairs: 2,
          all_complete_pairs: 2,
          variant_attempts: 6,
          missing_units: {
            total: 2,
            baseline: 1,
            candidate: 1,
            by_reason: { infra: 1, verifier_infra: 0, exhausted_retries: 0, not_started: 1 },
          },
        }),
      }),
    ])

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.report.counts.missing_units).toEqual({
      total: 2,
      baseline: 1,
      candidate: 1,
      by_reason: { infra: 1, verifier_infra: 0, exhausted_retries: 0, not_started: 1 },
    })
    expect(rendered.report.counts.endpoint_failures.total).toBe(0)
    expect(rendered.report.missingness_sensitivity).toMatchObject({
      status: "measured",
      entries: [
        {
          stage: "same_batch",
          result: { planned_cases: 4, complete_cases: 2, confirmation_eligible: false },
        },
      ],
    })
    expect(rendered.report.confirmation_readiness).toEqual({
      status: "measured",
      entries: [
        {
          stage: "same_batch",
          result: {
            read: "not_measured",
            reasons: ["confirmation_disabled"],
            power_guaranteed: false,
          },
        },
      ],
    })
    expect(rendered.markdown).toContain("Missingness sensitivity: **measured**")
    expect(rendered.markdown).toContain("Confirmation readiness: **measured**")
  })

  it("reports endpoint failures separately by arm and reason", () => {
    // Given
    const request = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, {
        accounting: accounting({
          unique_cases: 2,
          planned_primary_pairs: 2,
          primary_complete_pairs: 2,
          all_complete_pairs: 2,
          variant_attempts: 4,
          endpoint_failures: {
            total: 2,
            baseline: 1,
            candidate: 1,
            by_reason: { agent_timeout: 1, agent_budget: 1 },
          },
        }),
      }),
    ])

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.report.counts.endpoint_failures).toEqual({
      total: 2,
      baseline: 1,
      candidate: 1,
      by_reason: { agent_timeout: 1, agent_budget: 1 },
    })
    expect(rendered.report.counts.missing_units.total).toBe(0)
  })

  it("sums answer refusals across stages and omits the count where no stage had one", () => {
    // Given
    const withAnswers = (agentAnswer: number) =>
      accounting({
        unique_cases: 2,
        planned_primary_pairs: 2,
        primary_complete_pairs: 2,
        all_complete_pairs: 2,
        variant_attempts: 4,
        endpoint_failures: {
          total: 1 + agentAnswer,
          baseline: 1,
          candidate: agentAnswer,
          by_reason: { agent_timeout: 1, agent_budget: 0, agent_answer: agentAnswer },
        },
      })
    const request = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, { accounting: withAnswers(1) }),
      evaluated("held_in", "screened", false, { accounting: withAnswers(2) }),
    ])
    const without = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, {
        accounting: accounting({
          endpoint_failures: {
            total: 1,
            baseline: 1,
            candidate: 0,
            by_reason: { agent_timeout: 1, agent_budget: 0 },
          },
        }),
      }),
    ])

    // When
    const rendered = renderReviewReport(request)
    const plain = renderReviewReport(without)

    // Then
    expect(rendered.report.counts.endpoint_failures).toEqual({
      total: 5,
      baseline: 2,
      candidate: 3,
      by_reason: { agent_timeout: 2, agent_budget: 0, agent_answer: 3 },
    })
    expect(rendered.report.counts.missing_units.total).toBe(0)
    // A run with no refusal renders the bytes it rendered before the reason existed.
    expect(plain.report.counts.endpoint_failures.by_reason).toEqual({
      agent_timeout: 1,
      agent_budget: 0,
    })
    expect("agent_answer" in plain.report.counts.endpoint_failures.by_reason).toBe(false)
  })

  it("does not claim cross-stage unique cases when case identities are unavailable", () => {
    // Given
    const request = fixtureWithEvaluatedStages([
      evaluated("same_batch", "screened", false, {
        accounting: accounting({ unique_cases: 4 }),
      }),
      evaluated("held_in", "screened", false, {
        accounting: accounting({ unique_cases: 4 }),
      }),
    ])

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.report.counts.stage_case_units).toBe(8)
    expect(rendered.report.counts.unique_cases).toEqual({
      status: "not_measured",
      limitation: "case identities are unavailable for cross-stage deduplication",
    })
  })

  it("reports zero evaluated-stage units when every stage is closed", () => {
    // Given
    const request = fixture("indeterminate")

    // When
    const rendered = renderReviewReport(request)

    // Then
    expect(rendered.report.counts).toMatchObject({
      evaluated_stages: 0,
      stage_case_units: 0,
      unique_cases: {
        status: "not_measured",
        limitation: "no evaluated stage supplied case accounting",
      },
      planned_primary_pairs: 0,
      primary_complete_pairs: 0,
      all_complete_pairs: 0,
      variant_attempts: {
        status: "not_measured",
        limitation: "no evaluated stage supplied attempt accounting",
      },
    })
    expect(rendered.report.missingness_sensitivity).toEqual({
      status: "not_measured",
      entries: [],
    })
    expect(rendered.report.confirmation_readiness).toEqual({
      status: "not_measured",
      entries: [],
    })
    expect(rendered.markdown).toContain(
      "No recorded paired binary counts were sealed for this run.",
    )
  })
})
