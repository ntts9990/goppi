import { describe, expect, it } from "vitest"

import {
  type AnswerStop,
  AnswerStopSchema,
  CutAnswerCountsSchema,
  countCutAnswers,
  cutAnswerLines,
  recordedAnswerStop,
} from "../../../src/application/live-execution/answer-stop.js"

const LIMIT = 1024

function answers(...stops: readonly (AnswerStop["final"] | undefined)[]) {
  return stops.map((final) =>
    final === undefined ? {} : { answer_stop: { final, other_cut_responses: 0 } },
  )
}

describe("the end of an answer", () => {
  it.each([
    [{ last: "answer", outputTokens: 1024 }, "complete"],
    [{ last: "answer", outputTokens: null }, "complete"],
    [{ last: "cut", outputTokens: 1024 }, "output_limit"],
    [{ last: "cut", outputTokens: 1030 }, "output_limit"],
    [{ last: "cut", outputTokens: 1023 }, "before_output_limit"],
    [{ last: "cut", outputTokens: 0 }, "before_output_limit"],
    [{ last: "cut", outputTokens: null }, "limit_unknown"],
    [{ last: "other", outputTokens: 1024 }, "stopped_before_answer"],
  ] as const)("reads %j as %s", (end, final) => {
    // The step limit ends an attempt that has a score, so the cut of its last response counts.
    for (const disposition of [undefined, "agent_budget", "agent_answer"] as const)
      expect(recordedAnswerStop({ ...end, cutResponses: 3 }, LIMIT, disposition)).toEqual({
        final,
        other_cut_responses: end.last === "cut" ? 2 : 3,
      })
  })

  it.each(["infra", "agent_transport", "agent_timeout", "output_size_limit"] as const)(
    "names no cut answer, and keeps every cut response, when the attempt ended as %s",
    (disposition) => {
      for (const last of ["answer", "cut", "other"] as const)
        expect(
          recordedAnswerStop({ last, outputTokens: 1024, cutResponses: 1 }, LIMIT, disposition),
        ).toEqual({ final: "stopped_before_answer", other_cut_responses: 1 })
    },
  )

  it("records nothing when no message was completed", () => {
    expect(recordedAnswerStop(undefined, LIMIT)).toBeUndefined()
    expect(AnswerStopSchema.safeParse({ final: "other", other_cut_responses: 0 }).success).toBe(
      false,
    )
  })
})

describe("the number of cut answers", () => {
  it("counts every planned answer once, as checked, without an answer or not checked", () => {
    expect(
      countCutAnswers(
        [
          ...answers("complete", "output_limit", "before_output_limit", "limit_unknown", undefined),
          { answer_stop: { final: "stopped_before_answer", other_cut_responses: 5 } },
          { answer_stop: { final: "output_limit", other_cut_responses: 2 } },
        ],
        9,
      ),
    ).toEqual({
      checked: 5,
      not_checked: 3,
      stopped_before_answer: 1,
      output_limit: 2,
      before_output_limit: 1,
      limit_unknown: 1,
      other_cut_responses: 7,
    })
  })

  it("refuses more answers than the plan has, and more cuts than checked answers", () => {
    expect(() => countCutAnswers(answers("complete", "complete"), 1)).toThrow()
    const none = countCutAnswers([], 0)
    expect(CutAnswerCountsSchema.safeParse({ ...none, output_limit: 1 }).success).toBe(false)
  })
})

describe("the lines about cut answers", () => {
  const complete = countCutAnswers(answers("complete", "complete"), 2)
  const old = countCutAnswers(answers(undefined, undefined), 2)
  const cut = countCutAnswers(answers("output_limit", "limit_unknown"), 2)

  it("says nothing on the screen when nothing was cut or checked, but gives a report the numbers", () => {
    const pair = { baseline: complete, candidate: complete }
    expect(cutAnswerLines(undefined, "report")).toEqual([])
    expect(cutAnswerLines(pair, "screen")).toEqual([])
    expect(cutAnswerLines(pair, "report")).toEqual([
      "Cut answers: baseline 0 of 2, candidate 0 of 2.",
    ])
    expect(cutAnswerLines({ baseline: old, candidate: old }, "screen")).toEqual([])
    expect(cutAnswerLines({ baseline: old, candidate: old }, "report")).toEqual([
      "Cut answers: not checked.",
    ])
  })

  it("also gives a caution when both arms have the same number of cuts", () => {
    expect(cutAnswerLines({ baseline: cut, candidate: cut }, "screen")).toEqual([
      "Cut answers: baseline 2 of 2, candidate 2 of 2. A cut answer is scored as it is.",
      "Caution: the arms have the same number of cut answers, but the cuts can be in different cases or stages. They can still change the comparison result.",
      "Reason: 2 stopped at the output limit of the plan; 2 stopped, but the provider sent no complete token usage, so Goppi does not know which limit it reached.",
    ])
  })

  it.each([
    ["candidate", { baseline: complete, candidate: cut }],
    ["baseline", { baseline: cut, candidate: complete }],
  ] as const)("names the %s when it has more cuts", (arm, counts) => {
    expect(cutAnswerLines(counts, "screen")[1]).toBe(
      `Caution: the ${arm} has more cut answers. The cut can cause the difference between the arms. The change can also cause the cut.`,
    )
  })

  it("gives no caution when the comparison has no result", () => {
    const counts = { baseline: complete, candidate: cut }
    const lines = cutAnswerLines(counts, "screen")
    expect(cutAnswerLines(counts, "screen", { compared: false })).toEqual([lines[0], lines[2]])
  })

  /** An arm with old records shows how many answers nobody checked beside its cuts. */
  it("shows the answers that were not checked", () => {
    const part = countCutAnswers(answers("before_output_limit", undefined), 3)
    expect(cutAnswerLines({ baseline: old, candidate: part }, "screen")).toEqual([
      "Cut answers: baseline 0 of 0, candidate 1 of 1. Not checked: baseline 2, candidate 2. A cut answer is scored as it is.",
      expect.stringContaining("Caution: the candidate has more cut answers."),
      "Reason: 1 stopped before the output limit of the plan.",
    ])
  })

  const OTHER = "After them, the agent continued or the attempt ended without an answer."

  it("tells of the cut responses that are not cut answers, for each arm", () => {
    const answered = countCutAnswers(
      [{ answer_stop: { final: "complete", other_cut_responses: 3 } }],
      1,
    )
    const line = (counts: string) => `Cut model responses: ${counts}. ${OTHER}`
    expect(cutAnswerLines(answered, "screen")).toEqual([line("3")])
    expect(cutAnswerLines(answered, "report")).toEqual(["Cut answers: 0 of 1.", line("3")])
    expect(cutAnswerLines({ baseline: complete, candidate: answered }, "screen")).toEqual([
      line("baseline 0, candidate 3"),
    ])
  })

  it("calls them other responses when it also names cut answers", () => {
    const both = countCutAnswers(
      [{ answer_stop: { final: "output_limit", other_cut_responses: 3 } }],
      1,
    )
    expect(cutAnswerLines({ baseline: complete, candidate: both }, "screen").at(-1)).toBe(
      `Other cut model responses: baseline 0, candidate 3. ${OTHER}`,
    )
  })

  it("does not stay silent when no attempt gave an answer and a response was cut", () => {
    const refused = countCutAnswers(
      [{ answer_stop: { final: "stopped_before_answer", other_cut_responses: 1 } }],
      1,
    )
    const line = `Cut model responses: 1. ${OTHER}`
    expect(cutAnswerLines(refused, "screen")).toEqual([line])
    expect(cutAnswerLines(refused, "report")).toEqual([
      "Cut answers: 0 of 0. Stopped before an answer: 1.",
      line,
    ])
  })

  it("does not blame a cut for an attempt that gave no answer without one", () => {
    const stopped = countCutAnswers(answers("stopped_before_answer", "complete"), 2)
    expect(cutAnswerLines(stopped, "screen")).toEqual([])
    expect(cutAnswerLines(stopped, "report")).toEqual([
      "Cut answers: 0 of 1. Stopped before an answer: 1.",
    ])
  })
})
