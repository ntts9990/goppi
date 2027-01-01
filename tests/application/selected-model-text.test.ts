import { describe, expect, it } from "vitest"

import { localRunSelectedModelLines } from "../../src/application/local-run-classification.js"
import {
  baselineSelectedModelLines,
  runSelectedModelLines,
  selectedModelExportRefusalReason,
  selectedModelExportRemediation,
  selectedModelExportWarningLines,
} from "../../src/application/response-model-text.js"
import {
  baselineSelectedModel,
  runResponseModel,
  runSelectedModel,
  type SelectedModelAnswer,
} from "../../src/contracts/response-model.js"

const PLAN = { provider: "openai_compatible", model: "example-model-1" }
const BIG = { provider: "openai_compatible", model: "bigger-model" }
const RESULT = { effect: "comparison result" } as const
const SAME_MODEL = "make both versions use one and the same model, then compare again."
const EXPECTED = `If the model is the change that you test, this is expected. If not, ${SAME_MODEL}`
const COMPARISON = `Selected models and comparison: the comparison result can come from the model and not from your change. ${EXPECTED}`
const COST =
  "Selected models and cost: Goppi calculated the cost with the token prices of the plan, so the cost can be wrong, and the real cost can be above the cost cap."
const PLAN_IS = "The model of the plan is `openai_compatible/example-model-1`."
const CAUSE =
  "Goppi has no model names for a stage of a version if one of its cases did not end normally (a limit, a provider error or an interruption), or if the record is missing, damaged or too large."
const IGNORE = "If your harness never selects a model, ignore this line. If it can,"
const CORRECT =
  "correct the cause (`goppi run show --include-attempts` counts how the attempts ended), then compare again."
type Answers = readonly SelectedModelAnswer[]
const select = (
  baseline: Answers,
  candidate: Answers,
  {
    backend = "native",
    prices = false,
    without = 0,
  }: { backend?: "native" | "docker"; prices?: boolean; without?: number } = {},
) =>
  runSelectedModel({
    backend,
    plan: PLAN,
    costFromPlanPrices: prices,
    baseline: { answers: baseline, attemptsWithoutAnswer: 0 },
    candidate: { answers: candidate, attemptsWithoutAnswer: without },
  })

describe("the lines about the models that the harness selected", () => {
  it("give each arm, the unknown answers, the comparison and the cost apart", () => {
    expect(
      runSelectedModelLines(
        select([[PLAN], [PLAN]], [[BIG], [PLAN, BIG], undefined], { prices: true }),
        RESULT,
      ),
    ).toEqual([
      `Selected models: not the model of the plan. The harness selected for the baseline: the model of the plan (2 of 2 answers); for the candidate: \`openai_compatible/bigger-model\` (2 of 3 answers), the model of the plan (1 of 3 answers), Goppi cannot tell (1 of 3 answers). ${PLAN_IS}`,
      `Selected models, missing names: ${CAUSE}`,
      COMPARISON,
      COST,
    ])
  })

  it("do not say that one same other model explains a difference, or that the cost is wrong without prices", () => {
    expect(runSelectedModelLines(select([[BIG]], [[BIG]]), RESULT)).toEqual([
      `Selected models: not the model of the plan. The harness selected for the baseline: \`openai_compatible/bigger-model\` (1 of 1 answers); for the candidate: \`openai_compatible/bigger-model\` (1 of 1 answers). ${PLAN_IS}`,
      "Selected models and comparison: both versions used the same other model, so the comparison result says nothing about the model of the plan. To test the model of the plan, make both versions use it, then compare again.",
    ])
    expect(runSelectedModelLines(select([[PLAN], [BIG]], [[PLAN], [BIG]]), RESULT)[1]).toBe(
      COMPARISON,
    )
  })

  it("do not repeat the warning of the line about the response model names", () => {
    const record = (names: readonly string[]) => ({
      completed_messages: 1,
      other_name_messages: names.length,
      other_name_count: names.length,
      other_names: names,
    })
    const changed = select([[PLAN]], [[BIG]])
    const named = (names: readonly string[]) => ({
      ...RESULT,
      responseModel: runResponseModel(PLAN.model, {
        baseline: [record([])],
        candidate: [record(names)],
      }),
    })
    expect(runSelectedModelLines(changed, named(["served"]))[1]).toBe(
      `Selected models and comparison: ${EXPECTED}`,
    )
    expect(runSelectedModelLines(changed, named([]))[1]).toBe(COMPARISON)
  })

  it("are not there when each message used the model of the plan, and without a view", () => {
    expect(runSelectedModelLines(select([[PLAN]], [[PLAN]], { prices: true }), RESULT)).toEqual([])
    expect(runSelectedModelLines(undefined, RESULT)).toEqual([])
  })

  it("say for which answers Goppi cannot tell, also when only some names are missing", () => {
    const cannotTell = (who: string, risk: string) => [
      `Selected models: cannot tell for ${who}. ${CAUSE} ${IGNORE} ${risk}: ${CORRECT}`,
    ]
    const RISK = "the comparison result can come from the model"
    expect(
      runSelectedModelLines(select([[PLAN]], [[PLAN], undefined], { prices: true }), RESULT),
    ).toEqual(cannotTell("the candidate (1 of 2 answers)", `${RISK}, and the cost can be wrong`))
    expect(
      runSelectedModelLines(select([undefined], [[PLAN], undefined], { without: 1 }), RESULT),
    ).toEqual(
      cannotTell(
        "the baseline (1 of 1 answers) and the candidate (1 of 2 answers and 1 attempt without an answer)",
        RISK,
      ),
    )
    expect(runSelectedModelLines(select([[PLAN]], [[PLAN]], { without: 2 }), RESULT)).toEqual(
      cannotTell("the candidate (2 attempts without an answer)", RISK),
    )
    expect(
      runSelectedModelLines(select([undefined], [undefined], { backend: "docker" }), RESULT),
    ).toEqual([])
  })

  it("give another cause and advice when the plan has a name that Goppi does not store", () => {
    const hidden = { ...PLAN, model: "redacted" }
    const arm = { answers: [[hidden]], attemptsWithoutAnswer: 0 }
    expect(
      runSelectedModelLines(
        runSelectedModel({
          backend: "native",
          plan: hidden,
          costFromPlanPrices: false,
          baseline: arm,
          candidate: arm,
        }),
        RESULT,
      ),
    ).toEqual([
      `Selected models: cannot tell for the baseline (1 of 1 answers) and the candidate (1 of 1 answers). Goppi does not store the model name of this plan, so it cannot compare the names. ${IGNORE} the comparison result can come from the model: make sure that both versions use the same model.`,
    ])
  })

  it("claim no comparison that the view does not show", () => {
    const lines = (
      selected_model: ReturnType<typeof select>,
      observed_change: "better" | "incomplete" | "not_measured",
      comparison_result_reason: "improvement_rule_met" | "stage_closed" | "evidence_incomplete",
    ) =>
      localRunSelectedModelLines({
        selected_model,
        observed_change,
        comparison_result_reason,
      })
    const some = select([[PLAN]], [[PLAN], undefined])
    expect(lines(some, "better", "improvement_rule_met")[0]).toContain("the comparison result can")
    // The cost cap closed a stage. The view still shows the observed change of an earlier stage.
    expect(lines(some, "better", "stage_closed")[0]).toContain("the observed change can come from")
    expect(lines(some, "incomplete", "evidence_incomplete")).toEqual([])
    expect(lines(some, "not_measured", "stage_closed")).toEqual([])

    const allMissing = lines(select([[PLAN]], [undefined]), "incomplete", "evidence_incomplete")
    expect(allMissing).toHaveLength(1)
    expect(allMissing[0]).toContain(`${IGNORE} another model can have answered: ${CORRECT}`)

    const changed = select([[PLAN]], [[BIG]])
    expect(lines(changed, "better", "stage_closed")[1]).toContain("the observed change can come")
    const facts = lines(
      select([[PLAN]], [[BIG], undefined], { without: 1 }),
      "incomplete",
      "evidence_incomplete",
    )
    expect(facts).toHaveLength(1)
    expect(facts[0]).toContain("Goppi cannot tell (1 of 2 answers and 1 attempt without an answer)")
    expect(facts[0]).not.toMatch(/comparison|observed/u)
  })

  it("count the attempts of an arm that gave no answer", () => {
    expect(runSelectedModelLines(select([], [], { without: 6 }), RESULT)[0]).toContain(
      "cannot tell for the candidate (6 attempts without an answer).",
    )
    expect(runSelectedModelLines(select([[BIG]], [], { without: 2 }), RESULT)[0]).toContain(
      "for the candidate: Goppi cannot tell (2 attempts without an answer).",
    )
    expect(runSelectedModelLines(select([[BIG]], []), RESULT)[0]).toContain(
      "for the candidate: no answer.",
    )
  })

  it("hide a model that Goppi does not store and show five models", () => {
    const hidden = { ...PLAN, provider: "redacted" }
    const line = runSelectedModelLines(select([[PLAN]], [[hidden]]), RESULT)[0]
    expect(line).toContain("for the candidate: a model that Goppi does not show (1 of 1 answers).")
    expect(line).not.toContain("redacted")
    const models = (length: number) =>
      Array.from({ length }, (_, index) => ({ ...PLAN, model: `m${index + 10}` }))
    expect(runSelectedModelLines(select([[PLAN]], [models(7)]), RESULT)[0]).toContain(
      "`openai_compatible/m14` (1 of 1 answers), 2 more models.",
    )
    expect(runSelectedModelLines(select([[PLAN]], [models(17)]), RESULT)[0]).toContain(
      ", at least 11 more models.",
    )
  })

  it("formats baseline selected-model lines", () => {
    expect(
      baselineSelectedModelLines(
        baselineSelectedModel({
          plan: PLAN,
          costFromPlanPrices: true,
          arm: { answers: [[PLAN]], attemptsWithoutAnswer: 0 },
        }),
      ),
    ).toEqual([])
    expect(
      baselineSelectedModelLines(
        baselineSelectedModel({
          plan: PLAN,
          costFromPlanPrices: true,
          arm: { answers: [[BIG]], attemptsWithoutAnswer: 0 },
        }),
      ),
    ).toEqual([
      `Selected models: not the model of the plan. The harness selected \`openai_compatible/bigger-model\` (1 of 1 answers). ${PLAN_IS}`,
      COST,
    ])
    expect(
      baselineSelectedModelLines(
        baselineSelectedModel({
          plan: PLAN,
          costFromPlanPrices: false,
          arm: { answers: [undefined], attemptsWithoutAnswer: 0 },
        }),
      ),
    ).toEqual([
      "Selected models: cannot tell for 1 of 1 answers. Goppi has no model names for an attempt that ended before recording an assistant message (a limit, a provider error or an interruption). If your harness never selects a model, ignore this line.",
    ])
  })

  it("formats export refusal reasons and legacy cannot-tell warnings", () => {
    const oneArm = select([[PLAN]], [[BIG]])
    const bothArms = select([[BIG]], [[BIG]])
    const cannotTell = select([undefined], [[PLAN]])
    const planOnly = select([[PLAN]], [[PLAN]])
    if (!oneArm || !bothArms || !cannotTell || !planOnly) throw new Error("expected selected model")

    expect(selectedModelExportRefusalReason(oneArm)).toContain(
      "The harness selected another model than the plan declares in this run.",
    )
    expect(selectedModelExportRefusalReason(oneArm)).toContain("`openai_compatible/bigger-model`")
    expect(selectedModelExportRefusalReason(bothArms)).toContain(
      "The harness selected another model than the plan declares in both arms.",
    )
    expect(selectedModelExportRemediation("my-run")).toContain("goppi report --run my-run --human")
    expect(selectedModelExportWarningLines(cannotTell)).toEqual([
      `Warning: Selected models: cannot tell for the baseline (1 of 1 answers). ${CAUSE} The exported files name only the model of the plan and do not confirm which model the harness selected. Tell the person who reads them.`,
    ])
    expect(selectedModelExportWarningLines(planOnly)).toEqual([])
    expect(selectedModelExportWarningLines(oneArm)).toEqual([])
    expect(selectedModelExportWarningLines(undefined)).toEqual([])
  })
})
