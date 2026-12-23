import { z } from "zod"

import type { AgentRunnerAnswerEnd } from "../../runner/agent-runner.js"

const CountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

/** The ways a provider can cut an answer, as far as its own token count shows the limit. */
const CUT_REASONS = ["output_limit", "before_output_limit", "limit_unknown"] as const

/**
 * How a runner attempt ended. `output_limit`: the provider cut the last response at the output limit
 * of the plan. `before_output_limit`: the provider cut it, but reported fewer output tokens, as it does
 * when the context of the model is full. `limit_unknown`: the provider cut it and reported no complete
 * token usage. `stopped_before_answer`: the last response was a complete tool call, or a provider
 * error, the time limit, the output size limit or a fault ended the attempt. This is not the detail
 * `no_answer`: an agent that ended by itself without a text is checked. An attempt record without
 * this field was not checked.
 */
export const AnswerStopSchema = z
  .object({
    final: z.enum(["complete", ...CUT_REASONS, "stopped_before_answer"]),
    /** The cut responses of the attempt that `final` does not name. */
    other_cut_responses: CountSchema,
  })
  .strict()
  .readonly()
export type AnswerStop = z.infer<typeof AnswerStopSchema>

/**
 * `disposition` is how Goppi closed the attempt; absent when it gave an answer to check. The step
 * limit and an empty answer are scored as they are, so a cut can be their cause. After a provider
 * error, the time limit, the output size limit or a fault, the last completed response is not the end
 * of the attempt.
 */
export function recordedAnswerStop(
  end: AgentRunnerAnswerEnd | undefined,
  outputLimit: number,
  disposition?:
    | "completed"
    | "infra"
    | "agent_timeout"
    | "agent_budget"
    | "agent_transport"
    | "agent_answer"
    | "output_size_limit",
): AnswerStop | undefined {
  if (end === undefined) return undefined
  const scored =
    disposition === undefined || disposition === "agent_budget" || disposition === "agent_answer"
  const final = scored ? finalStop(end, outputLimit) : "stopped_before_answer"
  const named = final === "complete" || final === "stopped_before_answer" ? 0 : 1
  return { final, other_cut_responses: end.cutResponses - named }
}

function finalStop(end: AgentRunnerAnswerEnd, outputLimit: number): AnswerStop["final"] {
  if (end.last === "answer") return "complete"
  if (end.last === "other") return "stopped_before_answer"
  if (end.outputTokens === null) return "limit_unknown"
  return end.outputTokens >= outputLimit ? "output_limit" : "before_output_limit"
}

/**
 * The cut answers of one arm. `checked`, `stopped_before_answer` and `not_checked` together are all
 * answers that the plan has for the arm. An answer is not checked when its record is older, when
 * Claude gave it, or when no attempt completed a message.
 */
export const CutAnswerCountsSchema = z
  .object({
    checked: CountSchema,
    not_checked: CountSchema,
    /** Attempts that completed a response and ended without an answer; a cut one is in `checked`. */
    stopped_before_answer: CountSchema,
    output_limit: CountSchema,
    before_output_limit: CountSchema,
    limit_unknown: CountSchema,
    /** Counted by model response and not by answer. A cut answer is not one of them. */
    other_cut_responses: CountSchema,
  })
  .strict()
  .readonly()
  .refine((counts) => cutAnswers(counts) <= counts.checked, {
    message: "cut answers cannot exceed the checked answers",
  })
export type CutAnswerCounts = z.infer<typeof CutAnswerCountsSchema>

export const PairedCutAnswerCountsSchema = z
  .object({ baseline: CutAnswerCountsSchema, candidate: CutAnswerCountsSchema })
  .strict()
  .readonly()
export type PairedCutAnswerCounts = z.infer<typeof PairedCutAnswerCountsSchema>

/** `answers` holds one attempt for each answer: the last one with a completed message. */
export function countCutAnswers(
  answers: readonly Readonly<{ answer_stop?: AnswerStop | undefined }>[],
  plannedAnswers: number,
): CutAnswerCounts {
  const stops = answers.flatMap(({ answer_stop: stop }) => stop ?? [])
  const ended = (final: AnswerStop["final"]) => stops.filter((stop) => stop.final === final).length
  return CutAnswerCountsSchema.parse({
    checked: stops.length - ended("stopped_before_answer"),
    not_checked: plannedAnswers - stops.length,
    stopped_before_answer: ended("stopped_before_answer"),
    output_limit: ended("output_limit"),
    before_output_limit: ended("before_output_limit"),
    limit_unknown: ended("limit_unknown"),
    other_cut_responses: stops.reduce((sum, stop) => sum + stop.other_cut_responses, 0),
  })
}

/**
 * The lines about cut answers. A `screen` says nothing when the provider cut nothing. A `report`
 * always gives the numbers. Without an observed change there is nothing that a caution can be about.
 */
export function cutAnswerLines(
  counts: CutAnswerCounts | PairedCutAnswerCounts | undefined,
  place: "screen" | "report",
  { compared = true }: Readonly<{ compared?: boolean }> = {},
): readonly string[] {
  if (counts === undefined) return []
  const arms =
    "baseline" in counts
      ? [
          { name: "baseline ", ...counts.baseline },
          { name: "candidate ", ...counts.candidate },
        ]
      : [{ name: "", ...counts }]
  const total = (count: (arm: CutAnswerCounts) => number) =>
    arms.reduce((sum, arm) => sum + count(arm), 0)
  const each = (text: (arm: CutAnswerCounts) => number | string) =>
    arms.map((arm) => `${arm.name}${text(arm)}`).join(", ")
  const some = (label: string, count: (arm: CutAnswerCounts) => number) =>
    total(count) === 0 ? "" : ` ${label}: ${each(count)}.`
  const cuts = total(cutAnswers)
  if (total((arm) => arm.checked + arm.stopped_before_answer) === 0)
    return place === "screen" ? [] : ["Cut answers: not checked."]
  return [
    ...(cuts === 0 && place === "screen"
      ? []
      : [
          `Cut answers: ${each((arm) => `${cutAnswers(arm)} of ${arm.checked}`)}.${some(
            "Stopped before an answer",
            (arm) => arm.stopped_before_answer,
          )}${some("Not checked", (arm) => arm.not_checked)}${
            cuts === 0 ? "" : " A cut answer is scored as it is."
          }`,
        ]),
    ...("baseline" in counts && compared ? cautionLines(counts) : []),
    ...(cuts === 0 ? [] : [reasonLine(total)]),
    ...(total((arm) => arm.other_cut_responses) === 0
      ? []
      : [
          `${cuts === 0 ? "Cut" : "Other cut"} model responses: ${each((arm) => arm.other_cut_responses)}. After them, the agent continued or the attempt ended without an answer.`,
        ]),
  ]
}

/** Arms with the same number of cuts can still differ only by them, so any cut gives a caution. */
function cautionLines({ baseline, candidate }: PairedCutAnswerCounts): readonly string[] {
  const cuts = { baseline: cutAnswers(baseline), candidate: cutAnswers(candidate) }
  if (cuts.baseline + cuts.candidate === 0) return []
  if (cuts.baseline === cuts.candidate)
    return [
      "Caution: the arms have the same number of cut answers, but the cuts can be in different cases or stages. They can still change the comparison result.",
    ]
  return [
    `Caution: the ${cuts.candidate > cuts.baseline ? "candidate" : "baseline"} has more cut answers. The cut can cause the difference between the arms. The change can also cause the cut.`,
  ]
}

function reasonLine(total: (count: (arm: CutAnswerCounts) => number) => number): string {
  const atLimit = total((arm) => arm.output_limit)
  const before = total((arm) => arm.before_output_limit)
  const unknown = total((arm) => arm.limit_unknown)
  return `Reason: ${[
    ...(atLimit === 0 ? [] : [`${atLimit} stopped at the output limit of the plan`]),
    ...(before === 0 ? [] : [`${before} stopped before the output limit of the plan`]),
    ...(unknown === 0
      ? []
      : [
          `${unknown} stopped, but the provider sent no complete token usage, so Goppi does not know which limit it reached`,
        ]),
  ].join("; ")}.`
}

function cutAnswers(counts: Readonly<Record<(typeof CUT_REASONS)[number], number>>): number {
  return CUT_REASONS.reduce((sum, reason) => sum + counts[reason], 0)
}
