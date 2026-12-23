import { describe, expect, it } from "vitest"

import {
  hasCompletedMessage,
  lastAnsweredAttempts,
} from "../../../src/application/live-execution/answered-attempts.js"

const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, pi_reported_cost_usd: 0 }
const unknown = (completed_assistant_messages: number) => ({ completed_assistant_messages })

describe("a completed model message", () => {
  it.each([
    ["a Pi attempt with usage", { usage }, true],
    ["a Claude attempt or a baseline receipt with usage", { runner_usage: usage }, true],
    ["an answer without token usage", { unknown_cost: unknown(1) }, true],
    ["a baseline answer without token usage", { runner_unknown_cost: unknown(2) }, true],
    ["a provider error after one answer", { usage, provider_outage: unknown(1) }, true],
    ["a refused request", { unknown_cost: unknown(0) }, false],
    ["a refused request of a baseline run", { runner_unknown_cost: unknown(0) }, false],
    ["an attempt that ended before its first answer", {}, false],
  ] as const)("reads %s", (_name, attempt, expected) => {
    expect(hasCompletedMessage(attempt)).toBe(expected)
  })
})

type Attempt = Parameters<typeof lastAnsweredAttempts>[0][number] & Readonly<{ id: string }>

function attempt(id: string, overrides: Partial<Attempt> & { started?: string | null } = {}) {
  const { started = "2026-12-22T00:00:00.000Z", ...fields } = overrides
  return {
    id,
    operation: "runner",
    stage: "same_batch",
    variant: "baseline",
    case_id: "case-1",
    usage,
    receipt: { observed_started_at: started },
    ...fields,
  } satisfies Attempt
}
const refused = { usage: undefined, unknown_cost: unknown(0) }
const FIRST = "2026-12-22T00:00:01.000Z"
const SECOND = "2026-12-22T00:00:02.000Z"

describe("the last attempt with a completed message", () => {
  it.each([
    ["no attempt", [], []],
    ["one attempt", [attempt("a")], ["a"]],
    ["each arm on its own", [attempt("b"), attempt("c", { variant: "candidate" })], ["b", "c"]],
    [
      "each case, stage and repeat on its own",
      [
        attempt("case-1"),
        attempt("case-2", { case_id: "case-2" }),
        attempt("held-in", { stage: "held_in" }),
        attempt("repeat-1", { repeat_index: 1 }),
      ],
      ["case-1", "case-2", "held-in", "repeat-1"],
    ],
    [
      "the later attempt of a unit, in any stored order",
      [attempt("second", { started: SECOND }), attempt("first", { started: FIRST })],
      ["second"],
    ],
    [
      "the attempt with an answer when a later request is refused",
      [
        attempt("answered", { started: FIRST }),
        attempt("refused", { started: SECOND, ...refused }),
      ],
      ["answered"],
    ],
    [
      "the attempt with a start time before one without it",
      [attempt("timed", { started: FIRST }), attempt("untimed", { started: null })],
      ["timed"],
    ],
    ["nothing for a unit with refused requests only", [attempt("refused", refused)], []],
    [
      "no verifier and no candidate output",
      [
        attempt("verifier", { operation: "verifier" }),
        attempt("output", { operation: "candidate_output" }),
      ],
      [],
    ],
  ] as const)("gives %s", (_name, attempts, expected) => {
    expect(lastAnsweredAttempts<Attempt>(attempts).map(({ id }) => id)).toEqual(expected)
  })
})
