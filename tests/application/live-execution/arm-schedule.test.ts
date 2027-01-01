import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"
import {
  ARM_SCHEDULE_METHOD,
  ArmScheduleError,
  ArmScheduleSchema,
  assertArmScheduleCases,
  balancedArmRunOrder,
  calculateArmScheduleSeed,
  createArmSchedule,
  pairedSessionOrder,
  type ScheduledArm,
  scheduleFirstArms,
  sealedFirstArms,
} from "../../../src/application/live-execution/arm-schedule.js"

/**
 * The worked example of docs/LOCAL_NATIVE_EVALUATION.md and docs/LOCAL_DOCKER_EVALUATION.md,
 * which a reader recalculates there with `shasum`.
 */
const EXAMPLE_SEED = "sha256:cf66906248239b85f26bc6494307a2ea509ec924af64b0b8df0cb97a57292bc6"

/** The hash of the definition, written here a second time and not imported from the product. */
function framedSha256(parts: readonly string[]): string {
  const hash = createHash("sha256")
  for (const part of parts) hash.update(`${Buffer.byteLength(part, "utf8")}:`).update(part)
  return `sha256:${hash.digest("hex")}`
}

function count(arms: readonly ScheduledArm[], arm: ScheduledArm): number {
  return arms.filter((item) => item === arm).length
}

function caseIds(length: number): string[] {
  return Array.from({ length }, (_, index) => `case-${index + 1}`)
}

describe("arm schedule balanced_first_arm_per_case_v1", () => {
  it("gives the seed and the order of the worked example in the plan format document", () => {
    expect(calculateArmScheduleSeed({ example: "arm order" })).toBe(EXAMPLE_SEED)
    expect(framedSha256(["goppi:arm-schedule-seed:v1", '{"example":"arm order"}'])).toBe(
      EXAMPLE_SEED,
    )
    // Keys of held_in, repeat 0: case-b 76aa..., case-c 87dc..., case-d aa4e..., case-a cf9d...
    expect(
      framedSha256(["goppi:arm-schedule-case:v1", EXAMPLE_SEED, "held_in", "0", "case-a"]),
    ).toBe("sha256:cf9d6afb869294249013e9cb4feb8aab5bcf7f01013b6156908db70a91291f37")
    const four = ["case-a", "case-b", "case-c", "case-d"]
    expect(scheduleFirstArms(EXAMPLE_SEED, "held_in", 0, four)).toEqual([
      "candidate",
      "baseline",
      "baseline",
      "candidate",
    ])
    expect(scheduleFirstArms(EXAMPLE_SEED, "held_in", 1, four)).toEqual([
      "candidate",
      "candidate",
      "baseline",
      "baseline",
    ])
    // Three cases: the odd digit of held_out is 2, so baseline starts one case more in repeat 0
    // and candidate in repeat 1.
    expect(framedSha256(["goppi:arm-schedule-odd:v1", EXAMPLE_SEED, "held_out"]).slice(-1)).toBe(
      "2",
    )
    const three = ["case-e", "case-f", "case-g"]
    expect(scheduleFirstArms(EXAMPLE_SEED, "held_out", 0, three)).toEqual([
      "candidate",
      "baseline",
      "baseline",
    ])
    expect(scheduleFirstArms(EXAMPLE_SEED, "held_out", 1, three)).toEqual([
      "baseline",
      "candidate",
      "candidate",
    ])
  })

  it("follows the text definition for other seeds, stages, repeats and sizes", () => {
    for (const seedText of ["one", "two", "three"]) {
      const seed = framedSha256(["test-seed", seedText])
      for (const stage of ["same_batch", "held_in", "held_out"] as const)
        for (const repeatIndex of [0, 1, 2, 10])
          for (const size of [0, 1, 2, 3, 6, 7, 40]) {
            const ids = caseIds(size)
            const ranked = ids
              .map((caseId) => ({
                caseId,
                key: framedSha256([
                  "goppi:arm-schedule-case:v1",
                  seed,
                  stage,
                  String(repeatIndex),
                  caseId,
                ]),
              }))
              .sort((left, right) => (left.key < right.key ? -1 : 1))
            const oddDigit = Number.parseInt(
              framedSha256(["goppi:arm-schedule-odd:v1", seed, stage]).slice(-1),
              16,
            )
            const baselineFirst =
              size % 2 === 0
                ? size / 2
                : (size - 1) / 2 + ((oddDigit + repeatIndex) % 2 === 0 ? 1 : 0)
            const expectedBaseline = new Set(
              ranked.slice(0, baselineFirst).map(({ caseId }) => caseId),
            )
            expect(scheduleFirstArms(seed, stage, repeatIndex, ids)).toEqual(
              ids.map((caseId) => (expectedBaseline.has(caseId) ? "baseline" : "candidate")),
            )
          }
    }
  })

  it("starts half of the cases with each arm in every stage and repeat", () => {
    for (let trial = 0; trial < 50; trial += 1) {
      const seed = framedSha256(["balance", String(trial)])
      for (const size of [2, 4, 10, 64, 200]) {
        const arms = scheduleFirstArms(seed, "held_in", trial % 5, caseIds(size))
        expect(count(arms, "baseline")).toBe(size / 2)
        expect(count(arms, "candidate")).toBe(size / 2)
      }
    }
  })

  it("gives one arm one case more for an odd number and changes sides in the next repeat", () => {
    const extraInRepeatZero = new Set<ScheduledArm>()
    for (let trial = 0; trial < 50; trial += 1) {
      const seed = framedSha256(["odd", String(trial)])
      for (const size of [1, 3, 5, 21]) {
        const extras = [0, 1, 2, 3].map((repeatIndex) => {
          const arms = scheduleFirstArms(seed, "held_out", repeatIndex, caseIds(size))
          const difference = count(arms, "baseline") - count(arms, "candidate")
          expect(Math.abs(difference)).toBe(1)
          return difference > 0 ? "baseline" : "candidate"
        })
        expect(extras[1]).not.toBe(extras[0])
        expect(extras[2]).toBe(extras[0])
        expect(extras[3]).toBe(extras[1])
        if (extras[0] !== undefined) extraInRepeatZero.add(extras[0])
      }
    }
    // The seed decides the side of repeat 0: over many seeds both sides occur.
    expect(extraInRepeatZero).toEqual(new Set(["baseline", "candidate"]))
  })

  it("gives every stage and repeat its own order and does not depend on the case run order", () => {
    const seed = framedSha256(["independent"])
    const ids = caseIds(40)
    const orders = new Set(
      (["same_batch", "held_in", "held_out"] as const).flatMap((stage) =>
        [0, 1, 2].map((repeatIndex) => scheduleFirstArms(seed, stage, repeatIndex, ids).join(",")),
      ),
    )
    expect(orders.size).toBe(9)
    const reversed = [...ids].reverse()
    const forward = scheduleFirstArms(seed, "held_in", 0, ids)
    const backward = scheduleFirstArms(seed, "held_in", 0, reversed)
    expect(reversed.map((_, position) => backward[position])).toEqual([...forward].reverse())
  })

  it("refuses duplicate case IDs and an invalid repeat index", () => {
    expect(() => scheduleFirstArms(EXAMPLE_SEED, "held_in", 0, ["a", "a"])).toThrow(
      "ARM_SCHEDULE_CASES_INVALID",
    )
    expect(() => scheduleFirstArms(EXAMPLE_SEED, "held_in", -1, ["a"])).toThrow(
      "ARM_SCHEDULE_REPEAT_INVALID",
    )
    expect(() => scheduleFirstArms(EXAMPLE_SEED, "held_in", 0.5, ["a"])).toThrow(
      "ARM_SCHEDULE_REPEAT_INVALID",
    )
  })
})

describe("sealed arm schedule", () => {
  const stageCases = {
    same_batch: ["case-a", "case-b", "case-c", "case-d"],
    held_in: ["case-a", "case-b", "case-c", "case-d"],
    held_out: ["case-e", "case-f", "case-g"],
  }
  const schedule = createArmSchedule({ seed: EXAMPLE_SEED, repeats: 2, stageCases })

  it("holds the method, the seed, the case IDs and the first arm of every case", () => {
    expect(schedule.schema).toBe("goppi.arm_schedule.v1")
    expect(schedule.method).toBe(ARM_SCHEDULE_METHOD)
    expect(schedule.method).toBe("balanced_first_arm_per_case_v1")
    expect(schedule.seed).toBe(EXAMPLE_SEED)
    expect(schedule.stages.map(({ stage }) => stage)).toEqual(["same_batch", "held_in", "held_out"])
    expect(schedule.stages[1]).toEqual({
      stage: "held_in",
      case_ids: stageCases.held_in,
      repeats: [
        { repeat_index: 0, first_arms: ["candidate", "baseline", "baseline", "candidate"] },
        { repeat_index: 1, first_arms: ["candidate", "candidate", "baseline", "baseline"] },
      ],
    })
    expect(sealedFirstArms(schedule, "held_out", 1, stageCases.held_out)).toEqual([
      "baseline",
      "candidate",
      "candidate",
    ])
  })

  it("refuses a table, a seed, a method or a stage list that the definition does not give", () => {
    const plain = JSON.parse(JSON.stringify(schedule))
    expect(ArmScheduleSchema.safeParse(plain).success).toBe(true)

    const swapped = JSON.parse(JSON.stringify(schedule))
    swapped.stages[1].repeats[0].first_arms = ["baseline", "candidate", "candidate", "baseline"]
    expect(ArmScheduleSchema.safeParse(swapped).success).toBe(false)

    // All of one arm first: the order that the schedule exists to exclude.
    const allBaseline = JSON.parse(JSON.stringify(schedule))
    for (const repeat of allBaseline.stages[1].repeats)
      repeat.first_arms = repeat.first_arms.map(() => "baseline")
    expect(ArmScheduleSchema.safeParse(allBaseline).success).toBe(false)

    const otherSeed = { ...plain, seed: framedSha256(["another seed"]) }
    expect(ArmScheduleSchema.safeParse(otherSeed).success).toBe(false)

    expect(ArmScheduleSchema.safeParse({ ...plain, method: "balanced_v2" }).success).toBe(false)
    expect(
      ArmScheduleSchema.safeParse({ ...plain, stages: [...plain.stages].reverse() }).success,
    ).toBe(false)
    expect(
      ArmScheduleSchema.safeParse({ ...plain, stages: plain.stages.slice(0, 2) }).success,
    ).toBe(false)

    const shortRepeat = JSON.parse(JSON.stringify(schedule))
    shortRepeat.stages[2].repeats[0].first_arms.pop()
    expect(ArmScheduleSchema.safeParse(shortRepeat).success).toBe(false)

    const renumbered = JSON.parse(JSON.stringify(schedule))
    renumbered.stages[0].repeats[1].repeat_index = 5
    expect(ArmScheduleSchema.safeParse(renumbered).success).toBe(false)

    const duplicate = JSON.parse(JSON.stringify(schedule))
    duplicate.stages[0].case_ids[1] = duplicate.stages[0].case_ids[0]
    expect(ArmScheduleSchema.safeParse(duplicate).success).toBe(false)

    expect(ArmScheduleSchema.safeParse({ ...plain, author_seed: "mine" }).success).toBe(false)
  })

  it("refuses to read a table above the size limit before it calculates the table again", () => {
    // 3 stages x 1,334 cases x 100 repeats are 400,200 entries. The arms are left out, so a check
    // that goes on after the size gives other issues.
    const oversized = {
      ...schedule,
      stages: schedule.stages.map((stage) => ({
        ...stage,
        case_ids: caseIds(1_334),
        repeats: Array.from({ length: 100 }, (_, repeat_index) => ({
          repeat_index,
          first_arms: [],
        })),
      })),
    }
    const parsed = ArmScheduleSchema.safeParse(oversized)
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues.map(({ message, path }) => ({ message, path }))).toEqual([
      { message: "the schedule has more entries than a plan may seal", path: ["stages"] },
    ])
  })

  it("refuses the cases of another partition, another case order and a repeat it did not seal", () => {
    expect(() => assertArmScheduleCases(schedule, stageCases)).not.toThrow()
    for (const held_in of [
      ["case-a", "case-b", "case-c"],
      ["case-a", "case-b", "case-c", "case-x"],
      ["case-b", "case-a", "case-c", "case-d"],
      [...stageCases.held_in, "case-z"],
    ]) {
      let thrown: unknown
      try {
        assertArmScheduleCases(schedule, { ...stageCases, held_in })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(ArmScheduleError)
      expect((thrown as ArmScheduleError).code).toBe("ARM_SCHEDULE_CASES_MISMATCH")
    }
    expect(() => sealedFirstArms(schedule, "held_in", 2, stageCases.held_in)).toThrow(
      "ARM_SCHEDULE_REPEAT_MISSING",
    )
  })
})

describe("paired session order", () => {
  it("runs the two sessions of a case one after the other, the sealed first arm first", () => {
    expect(
      pairedSessionOrder(["x", "y", "z"], ["candidate", "baseline", "candidate"]).map(
        ({ arm, caseId, caseIndex }) => `${caseIndex}:${arm}:${caseId}`,
      ),
    ).toEqual([
      "0:candidate:x",
      "0:baseline:x",
      "1:baseline:y",
      "1:candidate:y",
      "2:candidate:z",
      "2:baseline:z",
    ])
    expect(() => pairedSessionOrder(["x", "y"], ["baseline"])).toThrow(
      "ARM_SCHEDULE_CASES_MISMATCH",
    )
  })
})

describe("order of the runs for any number of arms", () => {
  const cases = (count: number) => Array.from({ length: count }, (_, index) => `case-${index}`)

  it("gives for two arms the first arms of the definition, and the other arm second", () => {
    for (const count of [1, 2, 3, 4, 7, 12, 25]) {
      const caseIds = cases(count)
      const order = balancedArmRunOrder({
        seed: EXAMPLE_SEED,
        scope: "held_in",
        arms: ["baseline", "candidate"],
        caseIds,
        repeats: 3,
      })
      expect(order).toHaveLength(3)
      for (const [repeat, perCase] of order.entries()) {
        expect(perCase.map(([first]) => first)).toEqual(
          scheduleFirstArms(EXAMPLE_SEED, "held_in", repeat, caseIds),
        )
        for (const arms of perCase) expect([...arms].sort()).toEqual(["baseline", "candidate"])
      }
    }
  })

  it("gives each of three arms the start of an equal share and each position equally often", () => {
    // Given six cases: a multiple of the number of arms
    const arms = ["a", "b", "c"] as const
    const [repeat] = balancedArmRunOrder({
      seed: EXAMPLE_SEED,
      scope: "comparison",
      arms,
      caseIds: cases(6),
      repeats: 1,
    })
    if (repeat === undefined) throw new Error("expected one repeat")
    // Then every case runs each arm once, in the fixed order from its start arm,
    for (const order of repeat) {
      const start = arms.indexOf(order[0] as (typeof arms)[number])
      expect(order).toEqual([0, 1, 2].map((turn) => arms[(start + turn) % 3]))
    }
    // and each arm has each position of a case twice.
    for (const position of [0, 1, 2])
      for (const arm of arms)
        expect(repeat.filter((order) => order[position] === arm)).toHaveLength(2)
  })

  it("moves the extra cases round the arms from one repeat to the next", () => {
    // Given seven cases and three arms: one arm starts three cases, the others two
    const arms = ["a", "b", "c"] as const
    const order = balancedArmRunOrder({
      seed: EXAMPLE_SEED,
      scope: "comparison",
      arms,
      caseIds: cases(7),
      repeats: 3,
    })
    const starts = order.map((repeat) =>
      arms.map((arm) => repeat.filter(([first]) => first === arm).length),
    )
    for (const counts of starts) expect([...counts].sort()).toEqual([2, 2, 3])
    // Over three repeats every arm has the extra case once.
    expect(
      arms.map((_, index) => starts.reduce((sum, counts) => sum + (counts[index] ?? 0), 0)),
    ).toEqual([7, 7, 7])
    // Eight cases: two arms start three cases, and over three repeats every arm starts eight.
    const eight = balancedArmRunOrder({
      seed: EXAMPLE_SEED,
      scope: "comparison",
      arms,
      caseIds: cases(8),
      repeats: 3,
    }).map((repeat) => arms.map((arm) => repeat.filter(([first]) => first === arm).length))
    for (const counts of eight) expect([...counts].sort()).toEqual([2, 3, 3])
    expect(
      arms.map((_, index) => eight.reduce((sum, counts) => sum + (counts[index] ?? 0), 0)),
    ).toEqual([8, 8, 8])
  })

  it("gives the same order for the same input, one arm its only order, and refuses bad input", () => {
    const input = {
      seed: EXAMPLE_SEED,
      scope: "comparison",
      arms: ["a", "b", "c", "d"],
      caseIds: cases(9),
      repeats: 2,
    }
    expect(balancedArmRunOrder(input)).toEqual(balancedArmRunOrder(input))
    expect(balancedArmRunOrder({ ...input, scope: "other" })).not.toEqual(
      balancedArmRunOrder(input),
    )
    expect(balancedArmRunOrder({ ...input, arms: ["only"], repeats: 1 })).toEqual([
      cases(9).map(() => ["only"]),
    ])
    expect(balancedArmRunOrder({ ...input, caseIds: [] })).toEqual([[], []])
    expect(() => balancedArmRunOrder({ ...input, arms: [] })).toThrow("ARM_SCHEDULE_ARMS_INVALID")
    expect(() => balancedArmRunOrder({ ...input, arms: ["a", "a"] })).toThrow(
      "ARM_SCHEDULE_ARMS_INVALID",
    )
    expect(() => balancedArmRunOrder({ ...input, caseIds: ["x", "x"] })).toThrow(
      "ARM_SCHEDULE_CASES_INVALID",
    )
    expect(() => balancedArmRunOrder({ ...input, repeats: 0 })).toThrow(
      "ARM_SCHEDULE_REPEAT_INVALID",
    )
  })
})
