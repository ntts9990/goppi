import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { type DevelopmentStage, DevelopmentStageSchema } from "../../contracts/stage.js"

/**
 * The sealed order of a paired `goppi cycle`: which arm of each case starts first.
 *
 * Definition (`balanced_first_arm_per_case_v1`). `H(parts)` is SHA-256 over the parts in order,
 * each part framed as its UTF-8 byte length in decimal, a colon and its bytes; the result is
 * written as `sha256:` and 64 lowercase hex digits.
 *
 * 1. Seed. `seed = H(["goppi:arm-schedule-seed:v1", canonical JSON of the sealed plan without
 *    `arm_schedule` and without `content_digest`])`. The author gives no seed and goppi draws no
 *    random number, so sealing the same input again gives the same schedule.
 * 2. One stage and one repeat. The input is the stage name `s`, the repeat index `r` (decimal,
 *    from 0) and the `n` case IDs of the stage in their run order, which the approved partition
 *    fixes. Each case gets the key `H(["goppi:arm-schedule-case:v1", seed, s, r, case ID])`.
 *    The cases are ranked by key, ascending as text; equal keys keep their run order.
 * 3. Balance. `k` cases start with baseline and `n - k` with candidate, where `k = n / 2` for
 *    an even `n`. For an odd `n` one arm starts one case more: with
 *    `b = last hex digit of H(["goppi:arm-schedule-odd:v1", seed, s])`, baseline has the extra
 *    case when `b + r` is even and candidate when it is odd, so the extra case changes sides
 *    from one repeat of a stage to the next.
 * 4. Result. The `k` cases with the smallest keys start with baseline; the others start with
 *    candidate. The run order of the cases does not change: for each case in turn the first
 *    arm's session runs, then the other arm's session.
 *
 * Every stage and repeat has its own keys, so each gets its own order.
 */
export const ARM_SCHEDULE_METHOD = "balanced_first_arm_per_case_v1"

/**
 * The most first-arm entries one plan seals: the cases of the three stages, times the repeats.
 * An entry is about 12 bytes of the stored plan, so the table stays under 5 MB and every reader
 * of a plan can still read it. A larger design is refused when the plan is sealed.
 */
export const ARM_SCHEDULE_MAX_ENTRIES = 400_000

const SEED_DOMAIN = "goppi:arm-schedule-seed:v1"
const CASE_DOMAIN = "goppi:arm-schedule-case:v1"
const ODD_DOMAIN = "goppi:arm-schedule-odd:v1"

export const SCHEDULED_ARMS = ["baseline", "candidate"] as const
const ScheduledArmSchema = z.enum(SCHEDULED_ARMS)
export type ScheduledArm = z.infer<typeof ScheduledArmSchema>

const SCHEDULE_STAGES = ["same_batch", "held_in", "held_out"] as const satisfies readonly [
  DevelopmentStage,
  DevelopmentStage,
  DevelopmentStage,
]

/** Case IDs of each development stage, in the run order the approved partition fixes. */
export type ArmScheduleStageCases = Readonly<Record<DevelopmentStage, readonly string[]>>

const StageScheduleSchema = z
  .object({
    stage: DevelopmentStageSchema,
    /** Case IDs in run order. */
    case_ids: z.array(z.string().min(1)).max(100_000).readonly(),
    repeats: z
      .array(
        z
          .object({
            repeat_index: z.number().int().min(0).max(99),
            /** The arm whose session runs first, for each case of `case_ids` in turn. */
            first_arms: z.array(ScheduledArmSchema).readonly(),
          })
          .strict()
          .readonly(),
      )
      .min(1)
      .max(100)
      .readonly(),
  })
  .strict()
  .readonly()

/**
 * The schedule as a plan seals it. It is checked whole: the table must be the one the definition
 * gives for its own seed and case IDs. The plan checks the seed against its other content, and
 * a run checks the case IDs against the approved partition.
 */
export const ArmScheduleSchema = z
  .object({
    schema: z.literal("goppi.arm_schedule.v1"),
    method: z.literal(ARM_SCHEDULE_METHOD),
    seed: DigestSchema,
    stages: z.array(StageScheduleSchema).length(SCHEDULE_STAGES.length).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((schedule, context) => {
    // Checked first, so that a table over the limit is refused before anything is recalculated.
    if (scheduleEntries(schedule.stages) > ARM_SCHEDULE_MAX_ENTRIES) {
      context.addIssue({
        code: "custom",
        message: "the schedule has more entries than a plan may seal",
        path: ["stages"],
      })
      return
    }
    for (const [index, stage] of schedule.stages.entries()) {
      const path = ["stages", index]
      if (stage.stage !== SCHEDULE_STAGES[index]) {
        context.addIssue({
          code: "custom",
          message: "stages must be same_batch, held_in and held_out, in this order",
          path: [...path, "stage"],
        })
        continue
      }
      if (new Set(stage.case_ids).size !== stage.case_ids.length) {
        context.addIssue({
          code: "custom",
          message: "case IDs must be unique",
          path: [...path, "case_ids"],
        })
        continue
      }
      for (const [repeatIndex, repeat] of stage.repeats.entries()) {
        const expected = scheduleFirstArms(schedule.seed, stage.stage, repeatIndex, stage.case_ids)
        if (
          repeat.repeat_index !== repeatIndex ||
          repeat.first_arms.length !== expected.length ||
          repeat.first_arms.some((arm, position) => arm !== expected[position])
        )
          context.addIssue({
            code: "custom",
            message: "first arms must be the ones the schedule definition gives",
            path: [...path, "repeats", repeatIndex],
          })
      }
    }
  })

function scheduleEntries(
  stages: readonly Readonly<{ case_ids: readonly string[]; repeats: readonly unknown[] }>[],
): number {
  return stages.reduce(
    (entries, stage) => entries + stage.case_ids.length * stage.repeats.length,
    0,
  )
}
export type ArmSchedule = z.infer<typeof ArmScheduleSchema>

/** Step 1 of the definition: the seed of a plan, from its content without the schedule. */
export function calculateArmScheduleSeed(planWithoutSchedule: unknown): string {
  return calculateLengthPrefixedSha256([SEED_DOMAIN, canonicalJson(planWithoutSchedule)])
}

/** Steps 2 to 4 of the definition: the first arm of each case, in the run order of the cases. */
export function scheduleFirstArms(
  seed: string,
  stage: DevelopmentStage,
  repeatIndex: number,
  caseIds: readonly string[],
): readonly ScheduledArm[] {
  return startArms({ seed, scope: stage, arms: SCHEDULED_ARMS, caseIds }, repeatIndex)
}

/** What the order of the runs is made from. Nothing here knows a plan, a stage loop or a run. */
export type ArmRunOrderInput<A extends string> = Readonly<{
  seed: string
  /** Keeps the keys of one list of cases apart from another list; `goppi cycle` gives the stage. */
  scope: string
  /** The arms in their fixed order: one or more, each named once. */
  arms: readonly A[]
  /** The cases in their run order, each named once. */
  caseIds: readonly string[]
  repeats: number
}>

/**
 * The order of the runs: for each repeat, and for each case in its run order, the arms in the
 * order their sessions run. This function is the whole method; a loop only walks its result.
 *
 * It is steps 2 to 4 of the definition above, written for any number of arms `N`. The cases
 * are ranked by their keys. The ranking is cut into `N` blocks, in the order of the arms: the
 * cases of the first block start with the first arm, and so on. The blocks have `n / N` cases;
 * when `n` is not a multiple of `N`, the `n mod N` arms from position `(b + r) mod N` on, going
 * round, get one case more. A case runs the arms in their fixed order, starting with its start
 * arm and going round. So each arm starts an equal share of the cases, and has each position
 * of a case equally often, up to one case. For two arms this is the definition word for word.
 *
 * A plan seals two arms today (`first_arms`); no command runs this with another number.
 */
export function balancedArmRunOrder<A extends string>(
  input: ArmRunOrderInput<A>,
): readonly (readonly (readonly A[])[])[] {
  if (!Number.isSafeInteger(input.repeats) || input.repeats < 1)
    throw new TypeError("ARM_SCHEDULE_REPEAT_INVALID")
  return Array.from({ length: input.repeats }, (_, repeatIndex) =>
    startArms(input, repeatIndex).map((start) => {
      const from = input.arms.indexOf(start)
      return input.arms.map((_, turn) => input.arms[(from + turn) % input.arms.length] as A)
    }),
  )
}

/** The arm that starts each case of one repeat, in the run order of the cases. */
function startArms<A extends string>(
  input: Omit<ArmRunOrderInput<A>, "repeats">,
  repeatIndex: number,
): A[] {
  const { seed, scope, arms, caseIds } = input
  if (!Number.isSafeInteger(repeatIndex) || repeatIndex < 0)
    throw new TypeError("ARM_SCHEDULE_REPEAT_INVALID")
  if (arms.length === 0 || new Set(arms).size !== arms.length)
    throw new TypeError("ARM_SCHEDULE_ARMS_INVALID")
  if (new Set(caseIds).size !== caseIds.length) throw new TypeError("ARM_SCHEDULE_CASES_INVALID")
  const repeat = String(repeatIndex)
  const ranked = caseIds
    .map((caseId, position) => ({
      position,
      key: calculateLengthPrefixedSha256([CASE_DOMAIN, seed, scope, repeat, caseId]),
    }))
    .sort((left, right) =>
      left.key < right.key ? -1 : left.key > right.key ? 1 : left.position - right.position,
    )
  const share = Math.floor(caseIds.length / arms.length)
  const extra = caseIds.length % arms.length
  // Read only when a block needs one case more, as the definition does for an odd number.
  const firstExtra = extra === 0 ? 0 : (extraOffset(seed, scope) + repeatIndex) % arms.length
  const starts = new Array<A>(caseIds.length)
  let rank = 0
  for (const [armIndex, arm] of arms.entries()) {
    const hasExtra = (armIndex - firstExtra + arms.length) % arms.length < extra
    for (const { position } of ranked.slice(rank, rank + share + (hasExtra ? 1 : 0)))
      starts[position] = arm
    rank += share + (hasExtra ? 1 : 0)
  }
  return starts
}

/** `b` of the definition: the last hex digit of the hash that places the extra case. */
function extraOffset(seed: string, scope: string): number {
  return Number.parseInt(calculateLengthPrefixedSha256([ODD_DOMAIN, seed, scope]).slice(-1), 16)
}

/** The whole schedule of a plan: every stage and every repeat. */
export function createArmSchedule(
  input: Readonly<{ seed: string; repeats: number; stageCases: ArmScheduleStageCases }>,
): ArmSchedule {
  if (
    SCHEDULE_STAGES.reduce((cases, stage) => cases + input.stageCases[stage].length, 0) *
      input.repeats >
    ARM_SCHEDULE_MAX_ENTRIES
  )
    throw new ArmScheduleError("ARM_SCHEDULE_TOO_LARGE")
  return ArmScheduleSchema.parse({
    schema: "goppi.arm_schedule.v1",
    method: ARM_SCHEDULE_METHOD,
    seed: input.seed,
    stages: SCHEDULE_STAGES.map((stage) => ({
      stage,
      case_ids: [...input.stageCases[stage]],
      repeats: Array.from({ length: input.repeats }, (_, repeatIndex) => ({
        repeat_index: repeatIndex,
        first_arms: scheduleFirstArms(input.seed, stage, repeatIndex, input.stageCases[stage]),
      })),
    })),
  })
}

export class ArmScheduleError extends Error {
  constructor(
    readonly code:
      | "ARM_SCHEDULE_CASES_REQUIRED"
      | "ARM_SCHEDULE_CASES_MISMATCH"
      | "ARM_SCHEDULE_REPEAT_MISSING"
      | "ARM_SCHEDULE_TOO_LARGE",
  ) {
    super(code)
    this.name = "ArmScheduleError"
  }
}

/**
 * The sealed first arms of one stage and repeat. The case IDs the run is about to use must be
 * the ones the plan sealed, in the same order; a plan sealed for another partition is refused.
 */
export function sealedFirstArms(
  schedule: ArmSchedule,
  stage: DevelopmentStage,
  repeatIndex: number,
  caseIds: readonly string[],
): readonly ScheduledArm[] {
  const sealed = schedule.stages.find((item) => item.stage === stage)
  if (
    sealed === undefined ||
    sealed.case_ids.length !== caseIds.length ||
    sealed.case_ids.some((caseId, position) => caseId !== caseIds[position])
  )
    throw new ArmScheduleError("ARM_SCHEDULE_CASES_MISMATCH")
  const repeat = sealed.repeats[repeatIndex]
  if (repeat === undefined || repeat.repeat_index !== repeatIndex)
    throw new ArmScheduleError("ARM_SCHEDULE_REPEAT_MISSING")
  return repeat.first_arms
}

/** Refuses a schedule that was sealed for other cases, or another order, than the run will use. */
export function assertArmScheduleCases(
  schedule: ArmSchedule,
  stageCases: ArmScheduleStageCases,
): void {
  for (const stage of SCHEDULE_STAGES) sealedFirstArms(schedule, stage, 0, stageCases[stage])
}

export type PairedSession = Readonly<{ arm: ScheduledArm; caseId: string; caseIndex: number }>

/**
 * The runner sessions of one stage and repeat in the order they run: the two sessions of a case
 * run one after the other, the sealed first arm first.
 */
export function pairedSessionOrder(
  caseIds: readonly string[],
  firstArms: readonly ScheduledArm[],
): readonly PairedSession[] {
  if (firstArms.length !== caseIds.length) throw new ArmScheduleError("ARM_SCHEDULE_CASES_MISMATCH")
  return caseIds.flatMap((caseId, caseIndex) => {
    const first = firstArms[caseIndex]
    if (first === undefined) throw new ArmScheduleError("ARM_SCHEDULE_CASES_MISMATCH")
    const second: ScheduledArm = first === "baseline" ? "candidate" : "baseline"
    return [
      { arm: first, caseId, caseIndex },
      { arm: second, caseId, caseIndex },
    ]
  })
}
