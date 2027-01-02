import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"
import { type DevelopmentStage, DevelopmentStageSchema } from "../../contracts/stage.js"
import { printableJsonString } from "../../project/display-text.js"
import { ARM_SCHEDULE_METHOD, type ArmSchedule, type ScheduledArm } from "./arm-schedule.js"
import { type LocalCyclePlan, localPlanArmSchedule } from "./local-plan.js"

/**
 * The sealed order starts half of the planned cases with each arm. When some planned pairs have
 * no result, the pairs that are left can start more often with one arm, and a run view says so.
 */
export const ARM_ORDER_MISSING_PAIRS_LIMITATION =
  "Some planned pairs have no complete result, so the pairs that were compared may start more often with one arm than with the other. The sealed arm order balances the planned cases, not the cases that remain."

/**
 * How many repeats of a stage the view lists before it points to the plan. The view goes into
 * every run view, also the ones an agent reads through MCP, so it has a fixed upper number of entries; the
 * sealed plan has the whole table.
 */
export const ARM_ORDER_VIEW_REPEAT_LIMIT = 3
/** A stage with more cases than this gets the counts in the view and no case IDs. */
export const ARM_ORDER_VIEW_CASE_LIMIT = 100
/**
 * The stage whose case IDs no view names. `goppi evalset inspect` keeps them out of its output for
 * the same reason: an agent that works on a candidate reads these views and must not learn which
 * cases are held out. The counts stay, and the private sealed plan has the table.
 */
const UNNAMED_STAGE = "held_out" satisfies DevelopmentStage
/** How many case IDs one list of the human text names before it gives only the count. */
const HUMAN_CASE_LIMIT = 8

/**
 * A pair is the two runner sessions of one case in one stage and one repeat, so a case counts
 * once for each stage and repeat in which a session of it is stored.
 */
const ObservedArmOrderSchema = z
  .object({
    /** Pairs whose two stored runner sessions started in the planned order. */
    pairs_in_planned_order: z.number().int().nonnegative(),
    /** Pairs whose two stored runner sessions started in the other order. */
    pairs_in_other_order: z.number().int().nonnegative(),
    /** Pairs with a stored runner session but without two different start times to compare. */
    pairs_without_two_start_times: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()
export type ObservedArmOrder = z.infer<typeof ObservedArmOrderSchema>

const PlannedRepeatSchema = z
  .object({
    repeat_index: z.number().int().nonnegative(),
    /** How many cases have their baseline session planned first. */
    baseline_first_count: z.number().int().nonnegative(),
    /** How many cases have their candidate session planned first. */
    candidate_first_count: z.number().int().nonnegative(),
    /** Their case IDs in run order; left out for held-out and above the case limit of the view. */
    baseline_first: z.array(z.string()).readonly().optional(),
    candidate_first: z.array(z.string()).readonly().optional(),
  })
  .strict()
  .readonly()
  .superRefine((repeat, context) => {
    const lists = [
      [repeat.baseline_first, repeat.baseline_first_count],
      [repeat.candidate_first, repeat.candidate_first_count],
    ] as const
    if (
      (repeat.baseline_first === undefined) !== (repeat.candidate_first === undefined) ||
      lists.some(([list, count]) => list !== undefined && list.length !== count)
    )
      context.addIssue({ code: "custom", message: "planned repeat lists and counts disagree" })
  })

/**
 * The planned order of the two arms as a person reads it, from the sealed plan. `observed` is
 * added where stored runner sessions exist: it compares their start times with the plan and
 * never replaces it.
 */
export const ArmOrderViewSchema = z
  .object({
    planned: z.literal("sealed_first_arm_per_case"),
    method: z.literal(ARM_SCHEDULE_METHOD),
    seed: DigestSchema,
    stages: z
      .array(
        z
          .object({
            stage: DevelopmentStageSchema,
            /** The cases of the stage and the repeats of the plan. */
            cases: z.number().int().nonnegative(),
            repeats_total: z.number().int().positive(),
            /** The first repeats, at most `ARM_ORDER_VIEW_REPEAT_LIMIT` of them. */
            repeats: z.array(PlannedRepeatSchema).max(ARM_ORDER_VIEW_REPEAT_LIMIT).readonly(),
          })
          .strict()
          .readonly()
          .refine(
            ({ stage, repeats }) =>
              stage !== UNNAMED_STAGE ||
              repeats.every((repeat) => repeat.baseline_first === undefined),
            "held-out case IDs are not part of the view",
          ),
      )
      .readonly(),
    observed: ObservedArmOrderSchema.optional(),
  })
  .strict()
  .readonly()
export type ArmOrderView = z.infer<typeof ArmOrderViewSchema>

/** One stored runner session, reduced to what the order comparison reads. */
export type RunnerSessionStart = Readonly<{
  stage: DevelopmentStage
  repeatIndex: number
  arm: ScheduledArm
  caseId: string
  startedAt: string | null
}>

/** The planned arm order of a sealed plan, with the stored sessions of a run when there are any. */
export function localPlanArmOrderView(
  plan: LocalCyclePlan,
  sessions?: readonly RunnerSessionStart[],
): ArmOrderView {
  return planArmOrderView({
    schedule: localPlanArmSchedule(plan),
    ...(sessions === undefined ? {} : { sessions }),
  })
}

/** The planned arm order of a plan from its sealed schedule. */
export function planArmOrderView(
  input: Readonly<{
    schedule: ArmSchedule
    sessions?: readonly RunnerSessionStart[]
  }>,
): ArmOrderView {
  const observed =
    input.sessions === undefined || input.sessions.length === 0
      ? undefined
      : observeArmOrder(input.schedule, input.sessions)
  return {
    planned: "sealed_first_arm_per_case",
    method: input.schedule.method,
    seed: input.schedule.seed,
    stages: input.schedule.stages.map((stage) => ({
      stage: stage.stage,
      cases: stage.case_ids.length,
      repeats_total: stage.repeats.length,
      repeats: stage.repeats.slice(0, ARM_ORDER_VIEW_REPEAT_LIMIT).map((repeat) => {
        const startingWith = (arm: ScheduledArm) =>
          stage.case_ids.filter((_, position) => repeat.first_arms[position] === arm)
        const baselineFirst = startingWith("baseline")
        const candidateFirst = startingWith("candidate")
        return {
          repeat_index: repeat.repeat_index,
          baseline_first_count: baselineFirst.length,
          candidate_first_count: candidateFirst.length,
          ...(stage.stage === UNNAMED_STAGE || stage.case_ids.length > ARM_ORDER_VIEW_CASE_LIMIT
            ? {}
            : { baseline_first: baselineFirst, candidate_first: candidateFirst }),
        }
      }),
    })),
    ...(observed === undefined ? {} : { observed }),
  }
}

function observeArmOrder(
  schedule: ArmSchedule,
  sessions: readonly RunnerSessionStart[],
): ObservedArmOrder {
  const pairs = new Map<string, Partial<Record<ScheduledArm, string | null>>>()
  for (const session of sessions) {
    const key = `${session.stage}\u0000${session.repeatIndex}\u0000${session.caseId}`
    const pair = pairs.get(key) ?? {}
    pair[session.arm] = session.startedAt
    pairs.set(key, pair)
  }
  const plannedFirst = new Map<string, ScheduledArm>()
  for (const stage of schedule.stages)
    for (const repeat of stage.repeats)
      for (const [position, caseId] of stage.case_ids.entries()) {
        const first = repeat.first_arms[position]
        if (first !== undefined)
          plannedFirst.set(`${stage.stage}\u0000${repeat.repeat_index}\u0000${caseId}`, first)
      }
  let planned = 0
  let other = 0
  let unknown = 0
  for (const [key, pair] of pairs) {
    const baseline = startTime(pair.baseline)
    const candidate = startTime(pair.candidate)
    const first = plannedFirst.get(key)
    if (baseline === undefined || candidate === undefined || baseline === candidate) unknown += 1
    else if (first === undefined) other += 1
    else if ((baseline < candidate ? "baseline" : "candidate") === first) planned += 1
    else other += 1
  }
  return {
    pairs_in_planned_order: planned,
    pairs_in_other_order: other,
    pairs_without_two_start_times: unknown,
  }
}

function startTime(value: string | null | undefined): number | undefined {
  if (value === undefined || value === null) return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : time
}

/** The planned order in sentences, for the plan output, the run view and the report. */
export function armOrderLines(view: ArmOrderView): readonly string[] {
  const observed = view.observed === undefined ? [] : [observedLine(view.observed)]
  return [
    `Planned arm order: the two sessions of a case run one after the other, and the sealed schedule names the arm that starts (${view.method}, seed ${view.seed}). Half of the cases of each stage and repeat start with each arm; with an odd number one arm starts one case more.`,
    ...view.stages.flatMap((stage) => [
      ...stage.repeats.map(
        (repeat) =>
          `Planned order, ${stage.stage}, repeat ${repeat.repeat_index}: baseline first in ${caseList(repeat.baseline_first_count, repeat.baseline_first)}; candidate first in ${caseList(repeat.candidate_first_count, repeat.candidate_first)}.`,
      ),
      // Said whenever a line above left something out: a repeat, or case IDs of a list.
      ...(stage.repeats_total > stage.repeats.length ||
      stage.repeats.some(
        (repeat) =>
          repeat.baseline_first === undefined ||
          repeat.baseline_first_count > HUMAN_CASE_LIMIT ||
          repeat.candidate_first_count > HUMAN_CASE_LIMIT,
      )
        ? [
            `Planned order, ${stage.stage}: ${stage.stage === UNNAMED_STAGE ? "the case IDs of this stage are not shown, because the work on a candidate must not use them; " : ""}the whole table (${stage.cases} ${stage.cases === 1 ? "case" : "cases"}, ${stage.repeats_total} ${stage.repeats_total === 1 ? "repeat" : "repeats"}) is in arm_schedule of the sealed plan.`,
          ]
        : []),
    ]),
    ...observed,
  ]
}

function caseList(count: number, caseIds: readonly string[] | undefined): string {
  const counted = `${count} ${count === 1 ? "case" : "cases"}`
  if (count === 0 || caseIds === undefined) return counted
  const named = caseIds.slice(0, HUMAN_CASE_LIMIT).map(printableJsonString).join(", ")
  const more =
    caseIds.length > HUMAN_CASE_LIMIT ? `, and ${caseIds.length - HUMAN_CASE_LIMIT} more` : ""
  return `${counted} (${named}${more})`
}

function observedLine(observed: ObservedArmOrder): string {
  const total =
    observed.pairs_in_planned_order +
    observed.pairs_in_other_order +
    observed.pairs_without_two_start_times
  return `Stored start times: ${observed.pairs_in_planned_order} of ${total} session pairs with a stored session started in the planned order; ${observed.pairs_in_other_order} started in the other order; ${observed.pairs_without_two_start_times} have no two start times to compare. A session pair is one case in one stage and repeat.`
}
