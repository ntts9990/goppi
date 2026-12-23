import { describe, expect, it } from "vitest"

import {
  compareResponseModelNames,
  ResponseModelRecordSchema,
  responseModelArm,
  responseModelNamesMixed,
  runResponseModel,
} from "../../src/contracts/response-model.js"
import { recordPiResponseModel } from "../../src/runner/pi-response-model.js"

const NONE = undefined
const A = "served-model-a"
const B = "served-model-b"
const UNSAFE = "한국어-모델"
const OTHER_UNSAFE = "served\nmodel"
const many = Array.from({ length: 17 }, (_, index) => `served-model-${index + 1}`)
const recordNames = (names: readonly unknown[]) =>
  recordPiResponseModel(
    names.map((responseModel) => ({
      api: "openai-completions",
      ...(responseModel === undefined ? {} : { responseModel }),
    })),
  )
const arm = (answers: readonly (readonly (string | undefined)[])[]) =>
  answers.map((messages) => recordNames(messages))

describe("the record of one attempt", () => {
  it.each([
    ["no completed message", [], undefined],
    ["no other name", [NONE, NONE], [2, 0, 0, []]],
    ["one other name", [A, A], [2, 2, 1, [A]]],
    ["mixed with no other name", [A, NONE, B], [3, 2, 2, [A, B]]],
    ["first seen first", [B, A, B], [3, 3, 2, [B, A]]],
    ["one unsafe name twice", [UNSAFE, UNSAFE], [2, 2, 1, ["redacted"]]],
    ["two unsafe names", [UNSAFE, OTHER_UNSAFE], [2, 2, 2, ["redacted", "redacted"]]],
    ["a name with a key's shape", ["sk-fakeQzVxRtKw"], [1, 1, 1, ["redacted"]]],
    ["128 characters", ["a".repeat(128)], [1, 1, 1, ["a".repeat(128)]]],
    ["129 characters", ["a".repeat(129)], [1, 1, 1, ["redacted"]]],
    ["an empty name", [""], [1, 1, 1, ["redacted"]]],
    ["a lone surrogate", ["\ud800"], [1, 1, 1, ["redacted"]]],
    ["16 names", many.slice(0, 16), [16, 16, 16, many.slice(0, 16)]],
    ["17 names", many, [17, 17, 17, many.slice(0, 16)]],
    ["a name that is not a text", [7, null, { a: 1 }], [3, 3, 3, Array(3).fill("redacted")]],
  ] as const)("%s", (_, messages, expected) => {
    expect(recordNames(messages)).toEqual(
      expected && {
        completed_messages: expected[0],
        other_name_messages: expected[1],
        other_name_count: expected[2],
        other_names: expected[3],
      },
    )
  })
})

describe("a record that no check can come from", () => {
  it.each([
    ["an API that does not report another name", ["openai-responses"]],
    ["one such message beside a checked one", ["openai-completions", "google-generative-ai"]],
    ["a message without an API", [undefined]],
  ])("is absent for %s", (_, apis) => {
    expect(recordPiResponseModel(apis.map((api) => ({ api, responseModel: A })))).toBeUndefined()
  })

  it.each([
    ["more other names than messages", { completed_messages: 1, other_name_messages: 2 }],
    ["a name without a message", { other_name_messages: 0 }],
    ["fewer names than counted", { other_name_count: 2, other_name_messages: 2 }],
    ["the same name twice", { other_name_count: 2, other_name_messages: 2, other_names: [A, A] }],
    ["a name that can break a line", { other_names: ["a\nb"] }],
    ["an unknown field", { model: A }],
  ])("is refused for %s", (_, change) => {
    const record = {
      completed_messages: 2,
      other_name_messages: 1,
      other_name_count: 1,
      other_names: [A],
    }
    expect(ResponseModelRecordSchema.safeParse(record).success).toBe(true)
    expect(ResponseModelRecordSchema.safeParse({ ...record, ...change }).success).toBe(false)
  })
})

describe("the names of one arm", () => {
  it("counts an answer once for each name that came in it", () => {
    expect(responseModelArm(arm([[A, A, B], [A], [NONE], [A, NONE]]))).toEqual({
      answers_checked: 4,
      no_other_name_answers: 2,
      other_names: [
        { name: A, answers: 3 },
        { name: B, answers: 1 },
      ],
      other_names_complete: true,
    })
  })

  it("gives the same names in the same order for any order of the attempts", () => {
    const records = arm([[B], [A], [UNSAFE], [A, B]])
    expect(responseModelArm(records)).toEqual(responseModelArm([...records].reverse()))
    expect(responseModelArm(records)?.other_names.map(({ name }) => name)).toEqual([
      "redacted",
      A,
      B,
    ])
  })

  it("gives redacted names one entry, which can stand for more than one name", () => {
    expect(responseModelArm(arm([[UNSAFE, OTHER_UNSAFE], [UNSAFE]]))?.other_names).toEqual([
      { name: "redacted", answers: 2 },
    ])
  })

  it("is not checked when no attempt has a record", () => {
    expect(responseModelArm(arm([[], []]))).toBeNull()
  })

  it("is not checked when one answer has no record, as after a change of the Goppi version", () => {
    expect(responseModelArm(arm([[A], []]))).toBeNull()
    expect(runResponseModel("m", { baseline: arm([[A], []]), candidate: arm([[B]]) })).toEqual({
      requested: "m",
      name_sets: "not_checked",
      names_mixed: false,
      baseline: null,
      candidate: responseModelArm(arm([[B]])),
    })
    expect(runResponseModel("m", { baseline: [], candidate: [undefined] })).toBeUndefined()
  })
})

describe("the comparison of the two arms", () => {
  it.each([
    ["an arm without a checked answer", [], [[A]], "not_checked"],
    ["no other name in both", [[NONE]], [[NONE], [NONE]], "no_other_name"],
    ["no other name and the same other name in both", [[A], [NONE]], [[A, NONE]], "equal"],
    ["the same other name", [[A]], [[A], [A]], "equal"],
    ["the same two names, other counts", [[A], [A], [B]], [[A], [B], [B]], "equal"],
    ["another name only in the candidate", [[NONE]], [[A]], "different"],
    ["another name in a part of one arm", [[A]], [[A], [NONE]], "different"],
    ["two different names", [[A]], [[B]], "different"],
    ["a redacted name in one arm only", [[A]], [[UNSAFE]], "different"],
    ["a redacted name next to an equal name", [[A]], [[A], [UNSAFE]], "different"],
    ["redacted names in both arms", [[UNSAFE]], [[UNSAFE]], "not_comparable"],
    ["redacted in both, a visible name in one", [[UNSAFE]], [[UNSAFE], [A]], "different"],
    ["the same cut list in both arms", [many], [many], "not_comparable"],
    ["a name that the cut list can hide", [many], [many.slice(0, 16), [A]], "not_comparable"],
    ["a cut list against a complete list", [many], [[A]], "different"],
    ["a cut list and no other name in one arm", [many], [[...many, NONE]], "different"],
  ] as const)("%s", (_, baseline, candidate, expected) => {
    const sides = [responseModelArm(arm(baseline)), responseModelArm(arm(candidate))] as const
    expect(compareResponseModelNames(sides[0], sides[1])).toBe(expected)
    // The order of the arms does not change the answer.
    expect(compareResponseModelNames(sides[1], sides[0])).toBe(expected)
  })
})

describe("mixed names in one arm", () => {
  it.each([
    ["one name", [[A], [A]], false],
    ["two answers with other names", [[A], [B]], true],
    ["one answer with and one without another name", [[A], [NONE]], true],
    ["two names in one attempt", [[A, B]], true],
    ["two unsafe names in one attempt", [[UNSAFE, OTHER_UNSAFE]], true],
    ["unsafe names in two attempts, which can be one name", [[UNSAFE], [UNSAFE]], false],
    ["no checked answer", [[]], false],
  ] as const)("%s", (_, answers, expected) => {
    expect(responseModelNamesMixed(arm(answers))).toBe(expected)
  })
})
