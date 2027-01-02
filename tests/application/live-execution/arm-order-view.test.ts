import { describe, expect, it } from "vitest"
import {
  ARM_ORDER_VIEW_CASE_LIMIT,
  ARM_ORDER_VIEW_REPEAT_LIMIT,
  ArmOrderViewSchema,
  armOrderLines,
  localPlanArmOrderView,
  planArmOrderView,
  type RunnerSessionStart,
} from "../../../src/application/live-execution/arm-order-view.js"
import { createArmSchedule } from "../../../src/application/live-execution/arm-schedule.js"
import { createLocalNativeCyclePlan } from "../../../src/application/live-execution/native-plan.js"
import { createLocalDockerCyclePlan } from "../../../src/application/live-execution/plan.js"
import {
  dockerAuthoringOfVersion,
  nativeAuthoringOfVersion,
  RESOLVED_REFERENCES,
  STAGE_CASES,
} from "./plan-version-fixtures.js"

const SEED = "sha256:cf66906248239b85f26bc6494307a2ea509ec924af64b0b8df0cb97a57292bc6"
const stageCases = {
  same_batch: ["case-a", "case-b", "case-c", "case-d"],
  held_in: ["case-a", "case-b", "case-c", "case-d"],
  held_out: ["case-e", "case-f", "case-g"],
}
const schedule = createArmSchedule({ seed: SEED, repeats: 2, stageCases })
const scheduled = { schedule }

/** Sessions of held_in, repeat 0, one second apart in the given order. */
function starts(
  order: readonly (readonly ["baseline" | "candidate", string])[],
): RunnerSessionStart[] {
  return order.map(([arm, caseId], index) => ({
    stage: "held_in",
    repeatIndex: 0,
    arm,
    caseId,
    startedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString(),
  }))
}

describe("planned arm order of a plan with a sealed schedule", () => {
  it("names the first arm of the cases, per stage and repeat, from the plan", () => {
    const view = planArmOrderView(scheduled)
    expect(ArmOrderViewSchema.parse(view)).toEqual(view)
    expect(view).toMatchObject({
      planned: "sealed_first_arm_per_case",
      method: "balanced_first_arm_per_case_v1",
      seed: SEED,
    })
    if (view.planned !== "sealed_first_arm_per_case") throw new Error("expected a schedule view")
    expect(view.stages.map(({ stage }) => stage)).toEqual(["same_batch", "held_in", "held_out"])
    expect(view.stages[1]).toEqual({
      stage: "held_in",
      cases: 4,
      repeats_total: 2,
      repeats: [
        {
          repeat_index: 0,
          baseline_first_count: 2,
          candidate_first_count: 2,
          baseline_first: ["case-b", "case-c"],
          candidate_first: ["case-a", "case-d"],
        },
        {
          repeat_index: 1,
          baseline_first_count: 2,
          candidate_first_count: 2,
          baseline_first: ["case-c", "case-d"],
          candidate_first: ["case-a", "case-b"],
        },
      ],
    })
    expect(view.stages[2]?.repeats).toEqual([
      {
        repeat_index: 0,
        baseline_first_count: 2,
        candidate_first_count: 1,
      },
      {
        repeat_index: 1,
        baseline_first_count: 1,
        candidate_first_count: 2,
      },
    ])
    expect("observed" in view).toBe(false)
  })

  it("says in sentences that the order is planned, and who starts each case", () => {
    const lines = armOrderLines(planArmOrderView(scheduled))
    expect(lines[0]).toBe(
      `Planned arm order: the two sessions of a case run one after the other, and the sealed schedule names the arm that starts (balanced_first_arm_per_case_v1, seed ${SEED}). Half of the cases of each stage and repeat start with each arm; with an odd number one arm starts one case more.`,
    )
    expect(lines).toContain(
      'Planned order, held_in, repeat 0: baseline first in 2 cases ("case-b", "case-c"); candidate first in 2 cases ("case-a", "case-d").',
    )
    expect(lines).toContain(
      "Planned order, held_out, repeat 1: baseline first in 1 case; candidate first in 2 cases.",
    )
    expect(lines).toContain(
      "Planned order, held_out: the case IDs of this stage are not shown, because the work on a candidate must not use them; the whole table (3 cases, 2 repeats) is in arm_schedule of the sealed plan.",
    )
    expect(lines.every((line) => line.startsWith("Planned"))).toBe(true)
    expect(lines).toHaveLength(8)
  })

  it("never names a held-out case, in the view or in the text", () => {
    const view = planArmOrderView(scheduled)
    if (view.planned !== "sealed_first_arm_per_case") throw new Error("expected a schedule view")
    expect(view.stages[2]).toEqual({
      stage: "held_out",
      cases: 3,
      repeats_total: 2,
      repeats: schedule.stages[2]?.repeats.map(({ repeat_index, first_arms }) => ({
        repeat_index,
        baseline_first_count: first_arms.filter((arm) => arm === "baseline").length,
        candidate_first_count: first_arms.filter((arm) => arm === "candidate").length,
      })),
    })
    const shown = `${JSON.stringify(view)}${armOrderLines(view).join("\n")}`
    for (const caseId of stageCases.held_out) expect(shown).not.toContain(caseId)
    for (const caseId of stageCases.held_in) expect(shown).toContain(caseId)
    // A reader refuses a view that names them.
    const named = structuredClone(view) as unknown as {
      stages: { repeats: { baseline_first?: string[]; candidate_first?: string[] }[] }[]
    }
    const repeat = named.stages[2]?.repeats[0]
    if (repeat === undefined) throw new Error("expected a held-out repeat")
    const starting = (arm: string) =>
      stageCases.held_out.filter((_, i) => schedule.stages[2]?.repeats[0]?.first_arms[i] === arm)
    repeat.baseline_first = starting("baseline")
    repeat.candidate_first = starting("candidate")
    expect(ArmOrderViewSchema.safeParse(named).success).toBe(false)
  })

  it("keeps the view and the human text short for many repeats and many cases", () => {
    const cases = Array.from({ length: 40 }, (_, index) => `case-${index + 1}`)
    const large = createArmSchedule({
      seed: SEED,
      repeats: 10,
      stageCases: { same_batch: cases, held_in: cases, held_out: cases },
    })
    const view = planArmOrderView({ schedule: large })
    expect(ArmOrderViewSchema.parse(view)).toEqual(view)
    if (view.planned !== "sealed_first_arm_per_case") throw new Error("expected a schedule view")
    // The view lists the first repeats and says how many the plan has.
    expect(view.stages.map((stage) => [stage.cases, stage.repeats_total])).toEqual([
      [40, 10],
      [40, 10],
      [40, 10],
    ])
    expect(view.stages.every((stage) => stage.repeats.length === ARM_ORDER_VIEW_REPEAT_LIMIT)).toBe(
      true,
    )
    expect(view.stages[0]?.repeats[0]?.baseline_first).toHaveLength(20)
    const lines = armOrderLines(view)
    // Three repeats and one pointer for each of the three stages, after the first sentence.
    expect(lines).toHaveLength(1 + 3 * 4)
    expect(lines).toContain(
      "Planned order, held_in: the whole table (40 cases, 10 repeats) is in arm_schedule of the sealed plan.",
    )
    for (const line of lines.filter(
      (item) => item.includes("repeat 0") && !item.includes("held_out"),
    ))
      expect(line.match(/, and 12 more\)/g)).toHaveLength(2)
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(400)
  })

  it("gives counts and no case IDs for a stage above the case limit, so the view stays small", () => {
    // Given the largest plan: 100 repeats, and stages of 1,000 cases
    const cases = Array.from({ length: 1_000 }, (_, index) => `case-with-a-long-name-${index}`)
    const largest = createArmSchedule({
      seed: SEED,
      repeats: 100,
      stageCases: { same_batch: cases, held_in: cases, held_out: cases.slice(0, 333) },
    })
    // When
    const view = planArmOrderView({ schedule: largest })
    // Then
    expect(ArmOrderViewSchema.parse(view)).toEqual(view)
    if (view.planned !== "sealed_first_arm_per_case") throw new Error("expected a schedule view")
    expect(view.stages[0]).toEqual({
      stage: "same_batch",
      cases: 1_000,
      repeats_total: 100,
      repeats: [0, 1, 2].map((repeat_index) => ({
        repeat_index,
        baseline_first_count: 500,
        candidate_first_count: 500,
      })),
    })
    expect(view.stages[2]?.repeats.map((repeat) => repeat.baseline_first_count)).toEqual(
      expect.arrayContaining([166, 167]),
    )
    expect(JSON.stringify(view).length).toBeLessThan(2_000)
    const lines = armOrderLines(view)
    expect(lines).toContain(
      "Planned order, same_batch, repeat 0: baseline first in 500 cases; candidate first in 500 cases.",
    )
    expect(lines).toContain(
      "Planned order, same_batch: the whole table (1000 cases, 100 repeats) is in arm_schedule of the sealed plan.",
    )
    // A stage at the limit still names its cases.
    const atLimit = cases.slice(0, ARM_ORDER_VIEW_CASE_LIMIT)
    const bounded = planArmOrderView({
      schedule: createArmSchedule({
        seed: SEED,
        repeats: 100,
        stageCases: { same_batch: atLimit, held_in: atLimit, held_out: atLimit },
      }),
    })
    if (bounded.planned !== "sealed_first_arm_per_case") throw new Error("expected a schedule view")
    expect(bounded.stages[0]?.repeats[0]?.baseline_first).toHaveLength(50)
    // The largest view that names cases: 3 stages, 3 repeats, 100 case IDs each.
    expect(JSON.stringify(bounded).length).toBeLessThan(40_000)
  })

  it("refuses a view whose lists and counts disagree", () => {
    const view = planArmOrderView(scheduled)
    if (view.planned !== "sealed_first_arm_per_case") throw new Error("expected a schedule view")
    const [first, ...rest] = view.stages
    const repeat = first?.repeats[0]
    if (first === undefined || repeat === undefined) throw new Error("expected a first repeat")
    for (const changed of [
      { ...repeat, baseline_first_count: repeat.baseline_first_count + 1 },
      { repeat_index: 0, baseline_first_count: 2, candidate_first_count: 2, baseline_first: [] },
    ])
      expect(
        ArmOrderViewSchema.safeParse({
          ...view,
          stages: [{ ...first, repeats: [changed, ...first.repeats.slice(1)] }, ...rest],
        }).success,
      ).toBe(false)
  })

  it("prints a case ID with control characters as an escaped string", () => {
    const odd = createArmSchedule({
      seed: SEED,
      repeats: 1,
      stageCases: { same_batch: ["a\nb", "c"], held_in: ["a\nb", "c"], held_out: ["d"] },
    })
    const lines = armOrderLines(planArmOrderView({ schedule: odd }))
    expect(lines.join("\n")).toContain('"a\\nb"')
    expect(lines.some((line) => line.includes("\n"))).toBe(false)
  })

  it("compares stored start times with the plan and never replaces the plan", () => {
    // Given the planned order of held_in, repeat 0: candidate, baseline, baseline, candidate.
    const planned = starts([
      ["candidate", "case-a"],
      ["baseline", "case-a"],
      ["baseline", "case-b"],
      ["candidate", "case-b"],
      ["baseline", "case-c"],
      ["candidate", "case-c"],
      ["candidate", "case-d"],
      ["baseline", "case-d"],
    ])
    // When, Then
    expect(planArmOrderView({ ...scheduled, sessions: planned }).observed).toEqual({
      pairs_in_planned_order: 4,
      pairs_in_other_order: 0,
      pairs_without_two_start_times: 0,
    })

    // A stop after the first session of case-c: that case has one start time only.
    expect(planArmOrderView({ ...scheduled, sessions: planned.slice(0, 5) }).observed).toEqual({
      pairs_in_planned_order: 2,
      pairs_in_other_order: 0,
      pairs_without_two_start_times: 1,
    })

    // Sessions stored in the earlier order: two cases agree with the plan by chance, two do not.
    const earlier = starts([
      ["baseline", "case-a"],
      ["baseline", "case-b"],
      ["baseline", "case-c"],
      ["baseline", "case-d"],
      ["candidate", "case-a"],
      ["candidate", "case-b"],
      ["candidate", "case-c"],
      ["candidate", "case-d"],
    ])
    const differing = planArmOrderView({ ...scheduled, sessions: earlier })
    expect(differing.observed).toEqual({
      pairs_in_planned_order: 2,
      pairs_in_other_order: 2,
      pairs_without_two_start_times: 0,
    })
    expect(differing).toMatchObject({ planned: "sealed_first_arm_per_case", seed: SEED })
    expect(armOrderLines(differing).at(-1)).toBe(
      "Stored start times: 2 of 4 session pairs with a stored session started in the planned order; 2 started in the other order; 0 have no two start times to compare. A session pair is one case in one stage and repeat.",
    )
  })

  it("counts a missing, an unreadable and an equal start time as not comparable", () => {
    const sessions: RunnerSessionStart[] = [
      { stage: "held_in", repeatIndex: 0, arm: "baseline", caseId: "case-a", startedAt: null },
      {
        stage: "held_in",
        repeatIndex: 0,
        arm: "candidate",
        caseId: "case-a",
        startedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        stage: "held_in",
        repeatIndex: 0,
        arm: "baseline",
        caseId: "case-b",
        startedAt: "not a time",
      },
      {
        stage: "held_in",
        repeatIndex: 0,
        arm: "candidate",
        caseId: "case-b",
        startedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        stage: "held_in",
        repeatIndex: 0,
        arm: "baseline",
        caseId: "case-c",
        startedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        stage: "held_in",
        repeatIndex: 0,
        arm: "candidate",
        caseId: "case-c",
        startedAt: "2026-12-01T00:00:00.000Z",
      },
      // A session of a case, or of a repeat, that the plan does not name is not in planned order.
      {
        stage: "held_in",
        repeatIndex: 0,
        arm: "baseline",
        caseId: "case-x",
        startedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        stage: "held_in",
        repeatIndex: 0,
        arm: "candidate",
        caseId: "case-x",
        startedAt: "2026-12-01T00:00:01.000Z",
      },
    ]
    expect(planArmOrderView({ ...scheduled, sessions }).observed).toEqual({
      pairs_in_planned_order: 0,
      pairs_in_other_order: 1,
      pairs_without_two_start_times: 3,
    })
    expect(planArmOrderView({ ...scheduled, sessions: [] }).observed).toBeUndefined()
  })

  it("keeps the repeats apart when it compares", () => {
    // Given case-b, which the plan starts with baseline in repeat 0 and with candidate in
    // repeat 1, and stored sessions that start with baseline in both repeats.
    const sessions: RunnerSessionStart[] = [0, 1].flatMap((repeatIndex) =>
      (["baseline", "candidate"] as const).map((arm, position) => ({
        stage: "held_in" as const,
        repeatIndex,
        arm,
        caseId: "case-b",
        startedAt: new Date(Date.UTC(2026, 11, 1, 0, repeatIndex, position)).toISOString(),
      })),
    )
    // When, Then
    expect(planArmOrderView({ ...scheduled, sessions }).observed).toEqual({
      pairs_in_planned_order: 1,
      pairs_in_other_order: 1,
      pairs_without_two_start_times: 0,
    })
  })
})

describe("planned arm order refuses removed baseline_sessions_first views", () => {
  it("rejects baseline_sessions_first in ArmOrderViewSchema and accepts scheduled native v2 and Docker v5 plans", () => {
    expect(
      ArmOrderViewSchema.safeParse({
        planned: "baseline_sessions_first",
        effect: "anything",
        per_case_authoring_schema: "goppi.local_native_cycle_plan_authoring.v2",
      }).success,
    ).toBe(false)
    const resolved = {
      forSelfImprovementGate: true,
      ...RESOLVED_REFERENCES,
      stageCases: STAGE_CASES,
    }
    for (const plan of [
      createLocalNativeCyclePlan(nativeAuthoringOfVersion(2), resolved),
      createLocalDockerCyclePlan(dockerAuthoringOfVersion(5), resolved),
    ])
      expect(localPlanArmOrderView(plan).planned).toBe("sealed_first_arm_per_case")
  })
})
