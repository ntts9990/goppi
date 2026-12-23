import { describe, expect, it } from "vitest"
import {
  AnalysisPlanSchema,
  calculateAnalysisPlanDigest,
  StatisticsSelectionInputSchema,
} from "../../src/measurement/analysis-plan.js"
import { exampleAnalysisPlan } from "./analysis-plan-fixture.js"

type Json = Record<string, unknown>

function withSelection(change: (input: Json) => Json): Json {
  const plan = exampleAnalysisPlan()
  return { ...plan, selection_input: change(plan["selection_input"] as Json) }
}

describe("analysis plan", () => {
  it("accepts the synthetic compare-versions plan", () => {
    expect(AnalysisPlanSchema.parse(exampleAnalysisPlan())).toEqual(exampleAnalysisPlan())
  })

  it("keeps the selection input to the closed Eosa statistics_selection_input.v1 fields", () => {
    const input = StatisticsSelectionInputSchema.parse(exampleAnalysisPlan()["selection_input"])
    expect(Object.keys(input).sort()).toEqual([
      "counts",
      "goals",
      "measurement",
      "schema",
      "structure",
    ])
    expect(Object.keys(input.measurement).sort()).toEqual(["kind", "levels"])
    expect(Object.keys(input.structure).sort()).toEqual([
      "arms",
      "independent_units",
      "pairing",
      "planned_inventory",
      "unit_of_analysis",
    ])
    expect(Object.keys(input["counts"]).sort()).toEqual([
      "agent_configs",
      "complete_cases",
      "dimensions",
      "judges",
      "planned_cases",
      "runs",
      "unavailable_slots",
    ])
  })

  it.each([
    ["a top-level result value", (plan: Json) => ({ ...plan, p_value: 0.01 })],
    [
      "an outcome in the selection input",
      (plan: Json) => ({
        ...plan,
        selection_input: {
          ...(plan["selection_input"] as Json),
          cases: [{ case_id: "a", value: 1 }],
        },
      }),
    ],
    [
      "an effect in the counts",
      (_plan: Json) =>
        withSelection((input) => ({
          ...input,
          counts: { ...(input["counts"] as Json), effect: 0.2 },
        })),
    ],
    [
      "an interval in the primary specification",
      (plan: Json) => ({
        ...plan,
        primary_specification: {
          ...(plan["primary_specification"] as Json),
          interval: { low: 0, high: 1 },
        },
      }),
    ],
  ])("refuses %s", (_name, change) => {
    expect(AnalysisPlanSchema.safeParse(change(exampleAnalysisPlan())).success).toBe(false)
  })

  it.each([
    [
      "duplicate goals",
      withSelection((input) => ({ ...input, goals: ["compare_versions", "compare_versions"] })),
    ],
    ["an unknown goal", withSelection((input) => ({ ...input, goals: ["approve"] }))],
    [
      "ordinal measurement without levels",
      withSelection((input) => ({ ...input, measurement: { kind: "ordinal", levels: null } })),
    ],
    [
      "binary measurement with levels",
      withSelection((input) => ({ ...input, measurement: { kind: "binary", levels: 2 } })),
    ],
    [
      "more complete than planned cases",
      withSelection((input) => ({
        ...input,
        counts: { ...(input["counts"] as Json), complete_cases: 13 },
      })),
    ],
    [
      "more unavailable slots than planned arm slots",
      withSelection((input) => ({
        ...input,
        counts: { ...(input["counts"] as Json), unavailable_slots: 25 },
      })),
    ],
  ])("refuses a selection input with %s", (_name, plan) => {
    expect(AnalysisPlanSchema.safeParse(plan).success).toBe(false)
  })

  it.each([
    [
      "a primary hypothesis outside the families",
      (plan: Json) => ({
        ...plan,
        primary_specification: {
          ...(plan["primary_specification"] as Json),
          hypothesis_id: "other",
        },
      }),
    ],
    [
      "a hypothesis listed in two families",
      (plan: Json) => {
        const [family] = plan["test_families"] as Json[]
        return { ...plan, test_families: [family, { ...family, family_id: "copy" }] }
      },
    ],
    [
      "a hypothesis goal that is not declared",
      (plan: Json) => {
        const [family] = plan["test_families"] as Json[]
        const [first, ...rest] = (family?.["hypotheses"] ?? []) as Json[]
        return {
          ...plan,
          test_families: [
            { ...family, hypotheses: [{ ...first, goal: "judge_reliability" }, ...rest] },
          ],
        }
      },
    ],
    [
      "a multiplicity adjustment other than Holm",
      (plan: Json) => {
        const [family] = plan["test_families"] as Json[]
        return { ...plan, test_families: [{ ...family, multiplicity_adjustment: "none" }] }
      },
    ],
    [
      "a robustness option equal to the primary specification",
      (plan: Json) => ({
        ...plan,
        robustness_options: [
          {
            option_id: "same",
            dimension: "missing_handling",
            choice: "complete_case",
            robustness_required: true,
          },
        ],
      }),
    ],
    [
      "a robustness stage equal to the primary hypothesis stage",
      (plan: Json) => ({
        ...plan,
        robustness_options: [
          { option_id: "same", dimension: "stage", choice: "held_out", robustness_required: false },
        ],
      }),
    ],
    [
      "a robustness choice listed twice",
      (plan: Json) => {
        const [option] = plan["robustness_options"] as Json[]
        return { ...plan, robustness_options: [option, { ...option, option_id: "again" }] }
      },
    ],
  ])("refuses %s", (_name, change) => {
    expect(AnalysisPlanSchema.safeParse(change(exampleAnalysisPlan())).success).toBe(false)
  })

  it("digests the canonical plan, so any change to a sealed item changes the digest", () => {
    const plan = AnalysisPlanSchema.parse(exampleAnalysisPlan())
    const reordered = AnalysisPlanSchema.parse(
      Object.fromEntries(Object.entries(exampleAnalysisPlan()).reverse()),
    )
    expect(calculateAnalysisPlanDigest(reordered)).toBe(calculateAnalysisPlanDigest(plan))
    const changed = [
      withSelection((input) => ({ ...input, goals: ["compare_versions", "violation_rate"] })),
      {
        ...exampleAnalysisPlan(),
        test_families: [{ ...(plan["test_families"][0] as Json), alpha: 0.01 }],
      },
      {
        ...exampleAnalysisPlan(),
        primary_specification: { ...plan["primary_specification"], missing_handling: "worst_case" },
        robustness_options: [],
      },
      { ...exampleAnalysisPlan(), robustness_options: plan["robustness_options"].slice(1) },
    ].map((item) => calculateAnalysisPlanDigest(AnalysisPlanSchema.parse(item)))
    expect(new Set([calculateAnalysisPlanDigest(plan), ...changed]).size).toBe(5)
  })
})
