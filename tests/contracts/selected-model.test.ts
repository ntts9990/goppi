import { describe, expect, it } from "vitest"

import {
  BaselineSelectedModelSchema,
  baselineSelectedModel,
  RunSelectedModelSchema,
  recordHasOtherSelectedModel,
  recordOtherSelectedModels,
  runSelectedModel,
  type SelectedModel,
  type SelectedModelAnswer,
  SelectedModelRecordSchema,
  selectedModelArm,
} from "../../src/contracts/response-model.js"
import { recordPiSelectedModel } from "../../src/runner/pi-response-model.js"

const PLAN = { provider: "openai_compatible", model: "example-model-1" }
const BIG = { provider: "openai_compatible", model: "bigger-model" }
const OTHER = { provider: "openai_compatible", model: "other-model" }
const HIDDEN = { provider: "openai_compatible", model: "redacted" }
const many = (length: number) =>
  Array.from({ length }, (_, index) => ({
    ...PLAN,
    model: `model-${String(index).padStart(2, "0")}`,
  }))

const compare = (
  baseline: readonly SelectedModelAnswer[],
  candidate: readonly SelectedModelAnswer[],
  options: Readonly<{
    plan?: SelectedModel
    prices?: boolean
    /** Attempts without an answer, for each arm. */
    without?: readonly [number, number]
  }> = {},
) => {
  const selected = runSelectedModel({
    backend: "native",
    plan: options.plan ?? PLAN,
    costFromPlanPrices: options.prices ?? true,
    baseline: { answers: baseline, attemptsWithoutAnswer: options.without?.[0] ?? 0 },
    candidate: { answers: candidate, attemptsWithoutAnswer: options.without?.[1] ?? 0 },
  })
  if (selected !== undefined) expect(RunSelectedModelSchema.parse(selected)).toEqual(selected)
  return selected
}
/** status, comparison of the arms, mixed, cost */
const reading = (selected: ReturnType<typeof compare>) =>
  selected && [
    selected.status,
    selected.model_sets,
    selected.models_mixed,
    selected.cost_can_be_wrong,
  ]

describe("the models that the harness selected in the two arms", () => {
  const same = [PLAN, PLAN]
  it.each([
    ["no difference", [same, same], [same, same], ["plan_model", "equal", false, "not_seen"]],
    ["one arm, one answer each", [[PLAN]], [[BIG]], ["other_model", "different", false, "yes"]],
    ["the same other model", [[BIG]], [[BIG]], ["other_model", "equal", false, "yes"]],
    [
      "the model of the plan in one arm only",
      [[BIG]],
      [[BIG], [PLAN]],
      ["other_model", "different", true, "yes"],
    ],
    ["mixed in one answer", [same], [[PLAN, BIG]], ["other_model", "different", true, "yes"]],
    ["mixed over answers", [[PLAN], [BIG]], [[BIG], [PLAN]], ["other_model", "equal", true, "yes"]],
    [
      "the same model at another provider",
      [[PLAN]],
      [[{ ...PLAN, provider: "other_provider" }]],
      ["other_model", "different", false, "yes"],
    ],
    ["a hidden other model", [[PLAN]], [[HIDDEN]], ["other_model", "different", false, "yes"]],
    ["two hidden models", [[HIDDEN]], [[HIDDEN]], ["other_model", "not_comparable", false, "yes"]],
    [
      "a missing record",
      [[PLAN]],
      [[PLAN], undefined],
      ["cannot_tell", "not_comparable", false, "cannot_tell"],
    ],
    [
      "an answer without a message",
      [[PLAN]],
      [[]],
      ["cannot_tell", "not_comparable", false, "cannot_tell"],
    ],
    [
      "a missing record that can hide the same model",
      [[PLAN], undefined],
      [[PLAN], [BIG]],
      ["other_model", "not_comparable", true, "yes"],
    ],
    [
      "a missing record in the arm that has one model more",
      [[PLAN]],
      [[BIG], undefined],
      ["other_model", "different", false, "yes"],
    ],
    [
      "an arm that did not start",
      [[PLAN]],
      [],
      ["plan_model", "not_comparable", false, "not_seen"],
    ],
    ["no attempt at all", [], [], undefined],
  ] as const)("%s", (_, baseline, candidate, expected) => {
    expect(reading(compare(baseline, candidate))).toEqual(expected)
    // The order of the arms changes nothing.
    expect(reading(compare(candidate, baseline))).toEqual(expected)
  })

  it("are unknown for an attempt that started and gave no answer", () => {
    const unknown = ["cannot_tell", "not_comparable", false, "cannot_tell"]
    expect(reading(compare([[PLAN]], [], { without: [0, 1] }))).toEqual(unknown)
    expect(reading(compare([[PLAN]], [[PLAN]], { without: [0, 1] }))).toEqual(unknown)
    expect(reading(compare([], [], { without: [1, 0] }))).toEqual(unknown)
    expect(reading(compare([[BIG]], [[BIG]], { without: [1, 0] }))).toEqual([
      "other_model",
      "not_comparable",
      false,
      "yes",
    ])
  })

  it("cannot be told when the plan's name is hidden too", () => {
    expect(reading(compare([[HIDDEN]], [[HIDDEN]], { plan: HIDDEN }))).toEqual([
      "cannot_tell",
      "not_comparable",
      false,
      "cannot_tell",
    ])
    // A visible name and a visible provider are certainly not the hidden ones of the plan.
    expect(reading(compare([[HIDDEN]], [[BIG]], { plan: HIDDEN }))?.[0]).toBe("other_model")
    const elsewhere = { ...HIDDEN, provider: "other_provider" }
    expect(reading(compare([[HIDDEN]], [[elsewhere]], { plan: HIDDEN }))?.[0]).toBe("other_model")
  })

  it("leave the cost alone when it does not come from the prices of the plan", () => {
    expect(compare([[PLAN]], [[BIG]], { prices: false })?.cost_can_be_wrong).toBe("not_seen")
    expect(compare([[PLAN]], [undefined], { prices: false })?.cost_can_be_wrong).toBe("not_seen")
  })

  it("are different only when a cut list cannot hide the model", () => {
    const cut = [many(17)]
    expect(compare(cut, [[BIG]])?.model_sets).toBe("different")
    expect(compare(cut, cut)?.model_sets).toBe("not_comparable")
    expect(compare(cut, [[many(17)[16] ?? BIG]])?.model_sets).toBe("different")
    expect(compare([many(16)], [many(16)])?.model_sets).toBe("equal")
  })
})

describe("the count of one arm", () => {
  it("counts answers and messages, with the most used model first", () => {
    expect(
      selectedModelArm(PLAN, {
        answers: [[BIG, BIG], [OTHER, PLAN], [BIG, OTHER], [PLAN], [OTHER], undefined],
        attemptsWithoutAnswer: 2,
      }),
    ).toEqual({
      answers: 6,
      plan_model_answers: 2,
      unknown_answers: 1,
      attempts_without_answer: 2,
      other_models: [
        { ...OTHER, answers: 3, messages: 3 },
        { ...BIG, answers: 2, messages: 3 },
      ],
      other_models_complete: true,
    })
  })

  it("keeps 16 models and says when there were more", () => {
    const full = selectedModelArm(PLAN, { answers: [many(16)], attemptsWithoutAnswer: 0 })
    expect(full.other_models).toHaveLength(16)
    expect(full.other_models_complete).toBe(true)
    const cut = selectedModelArm(PLAN, {
      answers: [many(17), [many(17)[16] ?? BIG]],
      attemptsWithoutAnswer: 0,
    })
    expect(cut.other_models).toHaveLength(16)
    expect(cut.other_models[0]?.model).toBe("model-16")
    expect(cut.other_models_complete).toBe(false)
  })

  it("reads per-attempt SelectedModelRecord including hidden-to-hidden mismatch, equivalence, and size limit", () => {
    const rawPlan = { provider: "openai_compatible", model: "token-plan-1" }
    const rawOther = { provider: "openai_compatible", model: "token-other-2" }

    const record = SelectedModelRecordSchema.parse({
      messages: 3,
      model_count: 2,
      models: [
        { ...PLAN, messages: 1, plan_match: "plan" },
        { ...BIG, messages: 2, plan_match: "other" },
      ],
      other_than_plan: true,
    })
    expect(recordHasOtherSelectedModel(PLAN, record)).toBe(true)
    expect(recordOtherSelectedModels(PLAN, record)).toEqual([BIG])

    // 1. Same hidden plan model only -> plan_model, zero false positives.
    const hiddenPlanOnly = SelectedModelRecordSchema.parse(
      recordPiSelectedModel([rawPlan], rawPlan),
    )
    expect(hiddenPlanOnly).toEqual({
      messages: 1,
      model_count: 1,
      models: [{ ...HIDDEN, messages: 1, plan_match: "plan" }],
    })
    expect(recordHasOtherSelectedModel(HIDDEN, hiddenPlanOnly)).toBe(false)
    expect(
      runSelectedModel({
        backend: "native",
        plan: HIDDEN,
        costFromPlanPrices: true,
        baseline: { answers: [hiddenPlanOnly], attemptsWithoutAnswer: 0 },
        candidate: { answers: [hiddenPlanOnly], attemptsWithoutAnswer: 0 },
      }),
    ).toMatchObject({
      status: "plan_model",
      model_sets: "equal",
      models_mixed: false,
      cost_can_be_wrong: "not_seen",
      baseline: { plan_model_answers: 1, unknown_answers: 0, other_models: [] },
      candidate: { plan_model_answers: 1, unknown_answers: 0, other_models: [] },
    })
    expect(
      baselineSelectedModel({
        plan: HIDDEN,
        costFromPlanPrices: true,
        arm: { answers: [hiddenPlanOnly], attemptsWithoutAnswer: 0 },
      }),
    ).toMatchObject({
      status: "plan_model",
      cost_can_be_wrong: "not_seen",
      plan_model_answers: 1,
      unknown_answers: 0,
      other_models: [],
    })

    // 2. Different hidden model only -> other_models.messages = 1, models_mixed = false.
    const hiddenOtherOnly = SelectedModelRecordSchema.parse(
      recordPiSelectedModel([rawOther], rawPlan),
    )
    expect(hiddenOtherOnly).toEqual({
      messages: 1,
      model_count: 1,
      models: [{ ...HIDDEN, messages: 1, plan_match: "other" }],
      other_than_plan: true,
    })
    expect(
      runSelectedModel({
        backend: "native",
        plan: HIDDEN,
        costFromPlanPrices: true,
        baseline: { answers: [hiddenPlanOnly], attemptsWithoutAnswer: 0 },
        candidate: { answers: [hiddenOtherOnly], attemptsWithoutAnswer: 0 },
      }),
    ).toMatchObject({
      status: "other_model",
      model_sets: "different",
      models_mixed: false,
      cost_can_be_wrong: "yes",
      candidate: {
        plan_model_answers: 0,
        unknown_answers: 0,
        other_models: [{ ...HIDDEN, answers: 1, messages: 1 }],
      },
    })

    // 3. Mixed hidden plan + hidden other -> exact aggregate equivalence with non-hidden mix.
    const hiddenMix = SelectedModelRecordSchema.parse(
      recordPiSelectedModel([rawPlan, rawOther], rawPlan),
    )
    const plainMix = SelectedModelRecordSchema.parse(recordPiSelectedModel([PLAN, BIG], PLAN))
    expect(recordHasOtherSelectedModel(HIDDEN, hiddenMix)).toBe(true)
    expect(recordOtherSelectedModels(HIDDEN, hiddenMix)).toEqual([HIDDEN])

    const plainRun = runSelectedModel({
      backend: "native",
      plan: PLAN,
      costFromPlanPrices: true,
      baseline: { answers: [recordPiSelectedModel([PLAN], PLAN)], attemptsWithoutAnswer: 0 },
      candidate: { answers: [plainMix], attemptsWithoutAnswer: 0 },
    })
    const hiddenRun = runSelectedModel({
      backend: "native",
      plan: HIDDEN,
      costFromPlanPrices: true,
      baseline: { answers: [hiddenPlanOnly], attemptsWithoutAnswer: 0 },
      candidate: { answers: [hiddenMix], attemptsWithoutAnswer: 0 },
    })
    expect(hiddenRun).toMatchObject({
      status: plainRun?.status,
      model_sets: plainRun?.model_sets,
      models_mixed: plainRun?.models_mixed,
      cost_can_be_wrong: plainRun?.cost_can_be_wrong,
      baseline: plainRun?.baseline,
      candidate: {
        answers: plainRun?.candidate.answers,
        plan_model_answers: plainRun?.candidate.plan_model_answers,
        unknown_answers: plainRun?.candidate.unknown_answers,
        attempts_without_answer: plainRun?.candidate.attempts_without_answer,
        other_models: [
          {
            ...HIDDEN,
            answers: plainRun?.candidate.other_models[0]?.answers,
            messages: plainRun?.candidate.other_models[0]?.messages,
          },
        ],
        other_models_complete: plainRun?.candidate.other_models_complete,
      },
    })
    expect(hiddenRun?.models_mixed).toBe(true)
    expect(hiddenRun?.candidate.plan_model_answers).toBe(1)
    expect(hiddenRun?.candidate.unknown_answers).toBe(0)
    expect(hiddenRun?.candidate.other_models).toEqual([{ ...HIDDEN, answers: 1, messages: 1 }])

    const plainBaseline = baselineSelectedModel({
      plan: PLAN,
      costFromPlanPrices: true,
      arm: { answers: [plainMix], attemptsWithoutAnswer: 0 },
    })
    const hiddenBaseline = baselineSelectedModel({
      plan: HIDDEN,
      costFromPlanPrices: true,
      arm: { answers: [hiddenMix], attemptsWithoutAnswer: 0 },
    })
    expect(hiddenBaseline).toMatchObject({
      status: plainBaseline?.status,
      cost_can_be_wrong: plainBaseline?.cost_can_be_wrong,
      answers: plainBaseline?.answers,
      plan_model_answers: plainBaseline?.plan_model_answers,
      unknown_answers: plainBaseline?.unknown_answers,
      other_models: [{ ...HIDDEN, answers: 1, messages: 1 }],
    })

    // 4. 16-model limit exceeded with a 17th other model keeps other_than_plan and other_models_complete: false.
    const seventeenHidden = Array.from({ length: 17 }, (_, index) => ({
      provider: "openai_compatible",
      model: index === 0 ? "token-plan-1" : `token-other-${index}`,
    }))
    const cutHidden = SelectedModelRecordSchema.parse(
      recordPiSelectedModel(seventeenHidden, rawPlan),
    )
    expect(cutHidden.other_than_plan).toBe(true)
    expect(cutHidden.model_count).toBe(17)
    expect(cutHidden.models).toHaveLength(16)
    const cutHiddenRun = runSelectedModel({
      backend: "native",
      plan: HIDDEN,
      costFromPlanPrices: true,
      baseline: { answers: [hiddenPlanOnly], attemptsWithoutAnswer: 0 },
      candidate: { answers: [cutHidden], attemptsWithoutAnswer: 0 },
    })
    expect(cutHiddenRun).toMatchObject({
      status: "other_model",
      models_mixed: true,
      cost_can_be_wrong: "yes",
      candidate: {
        plan_model_answers: 1,
        unknown_answers: 0,
        other_models: [{ ...HIDDEN, answers: 1, messages: 15 }],
        other_models_complete: false,
      },
    })

    const cutRecord = SelectedModelRecordSchema.parse({
      messages: 17,
      model_count: 17,
      models: many(16).map((model) => ({ ...model, messages: 1 })),
      other_than_plan: true,
    })
    const cutArm = selectedModelArm(PLAN, {
      answers: [cutRecord],
      attemptsWithoutAnswer: 0,
    })
    expect(cutArm.other_models).toHaveLength(16)
    expect(cutArm.other_models_complete).toBe(false)

    // 5. Untagged SelectedModelRecord (no plan_match) with other_than_plan + multiple redacted entries
    // must preserve unknown_answers and never over-count ambiguous entries as other.
    const untaggedAmbiguous = SelectedModelRecordSchema.parse({
      messages: 2,
      model_count: 2,
      models: [
        { ...HIDDEN, messages: 1 },
        { ...HIDDEN, messages: 1 },
      ],
      other_than_plan: true,
    })
    expect(recordHasOtherSelectedModel(HIDDEN, untaggedAmbiguous)).toBe(true)
    expect(recordOtherSelectedModels(HIDDEN, untaggedAmbiguous)).toEqual([HIDDEN])
    const untaggedArm = selectedModelArm(HIDDEN, {
      answers: [untaggedAmbiguous],
      attemptsWithoutAnswer: 0,
    })
    expect(untaggedArm).toMatchObject({
      answers: 1,
      plan_model_answers: 0,
      unknown_answers: 1,
      other_models: [],
      other_models_complete: true,
    })
    expect(
      runSelectedModel({
        backend: "native",
        plan: HIDDEN,
        costFromPlanPrices: true,
        baseline: { answers: [hiddenPlanOnly], attemptsWithoutAnswer: 0 },
        candidate: { answers: [untaggedAmbiguous], attemptsWithoutAnswer: 0 },
      }),
    ).toMatchObject({
      status: "other_model",
      model_sets: "not_comparable",
      models_mixed: true,
      cost_can_be_wrong: "yes",
      candidate: { unknown_answers: 1, other_models: [] },
    })
    expect(
      baselineSelectedModel({
        plan: HIDDEN,
        costFromPlanPrices: true,
        arm: { answers: [untaggedAmbiguous], attemptsWithoutAnswer: 0 },
      }),
    ).toMatchObject({
      status: "other_model",
      cost_can_be_wrong: "yes",
      unknown_answers: 1,
      other_models: [],
    })
    // Untagged single-model record (model_count === 1) with other_than_plan has no ambiguity.
    const untaggedSole = SelectedModelRecordSchema.parse({
      messages: 2,
      model_count: 1,
      models: [{ ...HIDDEN, messages: 2 }],
      other_than_plan: true,
    })
    expect(
      selectedModelArm(HIDDEN, { answers: [untaggedSole], attemptsWithoutAnswer: 0 }),
    ).toMatchObject({
      plan_model_answers: 0,
      unknown_answers: 0,
      other_models: [{ ...HIDDEN, answers: 1, messages: 2 }],
    })

    // Invalid counts and contradictory plan_match tags are refused by the schema.
    for (const invalid of [
      { messages: 1, model_count: 2, models: [{ ...PLAN, messages: 1 }] },
      {
        messages: 2,
        model_count: 2,
        models: [
          { ...HIDDEN, messages: 1, plan_match: "plan" },
          { ...HIDDEN, messages: 1, plan_match: "plan" },
        ],
      },
      {
        messages: 1,
        model_count: 1,
        models: [{ ...HIDDEN, messages: 1, plan_match: "other" }],
      },
    ])
      expect(SelectedModelRecordSchema.safeParse(invalid).success).toBe(false)
  })

  it("summarizes a single-arm baseline run", () => {
    const ok = baselineSelectedModel({
      plan: PLAN,
      costFromPlanPrices: true,
      arm: { answers: [[PLAN]], attemptsWithoutAnswer: 0 },
    })
    expect(BaselineSelectedModelSchema.parse(ok)).toMatchObject({
      status: "plan_model",
      cost_can_be_wrong: "not_seen",
      plan_model_answers: 1,
    })
    const changed = baselineSelectedModel({
      plan: PLAN,
      costFromPlanPrices: true,
      arm: { answers: [[BIG]], attemptsWithoutAnswer: 0 },
    })
    expect(BaselineSelectedModelSchema.parse(changed)).toMatchObject({
      status: "other_model",
      cost_can_be_wrong: "yes",
      other_models: [{ ...BIG, answers: 1, messages: 1 }],
    })
    const openRouter = baselineSelectedModel({
      plan: PLAN,
      costFromPlanPrices: false,
      arm: { answers: [[BIG]], attemptsWithoutAnswer: 0 },
    })
    expect(openRouter?.cost_can_be_wrong).toBe("not_seen")
    const unknown = baselineSelectedModel({
      plan: PLAN,
      costFromPlanPrices: true,
      arm: { answers: [], attemptsWithoutAnswer: 1 },
    })
    expect(unknown).toMatchObject({
      status: "cannot_tell",
      cost_can_be_wrong: "cannot_tell",
      attempts_without_answer: 1,
    })
    expect(
      baselineSelectedModel({
        plan: PLAN,
        costFromPlanPrices: true,
        arm: { answers: [], attemptsWithoutAnswer: 0 },
      }),
    ).toBeUndefined()
  })
})
