import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import {
  ARM_SCHEDULE_MAX_ENTRIES,
  ArmScheduleError,
  calculateArmScheduleSeed,
  createArmSchedule,
  type ScheduledArm,
} from "../../../src/application/live-execution/arm-schedule.js"
import { localPlanArmSchedule } from "../../../src/application/live-execution/local-plan.js"
import {
  createLocalNativeCyclePlan,
  LocalNativeCyclePlanAuthoringSchema,
  LocalNativeCyclePlanSchema,
  loadLocalNativeCyclePlan,
  SCHEDULED_NATIVE_PLAN_AUTHORING_SCHEMA,
  storeLocalNativeCyclePlan,
} from "../../../src/application/live-execution/native-plan.js"
import {
  createLocalDockerCyclePlan,
  declaresEvaluationCriteria,
  LocalDockerCyclePlanAuthoringSchema,
  LocalDockerCyclePlanSchema,
  loadLocalDockerCyclePlan,
  requiresHoldoutExposureReceipt,
  SCHEDULED_DOCKER_PLAN_AUTHORING_SCHEMA,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { DocumentVersionError } from "../../../src/measurement/document-version.js"
import {
  dockerAuthoringOfVersion,
  nativeAuthoringOfVersion,
  RESOLVED_REFERENCES,
  STAGE_CASES,
} from "./plan-version-fixtures.js"

const SCHEDULED = { forSelfImprovementGate: true, ...RESOLVED_REFERENCES, stageCases: STAGE_CASES }

/**
 * Content digests of the fixed authoring files of plan-version-fixtures.ts, calculated with the
 * code before the arm schedule existed (integration/0.0.6 at 40cbd0c8). A plan sealed from an
 * earlier authoring version must keep them.
 */
function count(arms: readonly ScheduledArm[], arm: ScheduledArm): number {
  return arms.filter((item) => item === arm).length
}

function dockerDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256(["goppi:local-docker-cycle-plan:v5", canonicalJson(payload)])
}

function nativeDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256(["goppi:local-native-cycle-plan:v2", canonicalJson(payload)])
}

describe("removed fixed-order plan versions are refused with VERSION_NOT_READ", () => {
  it.each([
    [3, 1],
    [3, 3],
    [4, 1],
    [4, 2],
  ] as const)("refuses removed Docker authoring v%i with %i repeats", (version, repeats) => {
    const authoring = dockerAuthoringOfVersion(version, repeats)
    expect(() => createLocalDockerCyclePlan(authoring, SCHEDULED)).toThrow(DocumentVersionError)
    try {
      createLocalDockerCyclePlan(authoring, SCHEDULED)
    } catch (error) {
      expect(error).toMatchObject({
        code: "VERSION_NOT_READ",
        version: `goppi.local_docker_cycle_plan_authoring.v${version}`,
        remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
      })
    }
    expect(LocalDockerCyclePlanAuthoringSchema.safeParse(authoring).success).toBe(false)
  })

  it.each([1, 2] as const)("refuses removed native authoring v1 with %i repeats", (repeats) => {
    const authoring = nativeAuthoringOfVersion(1, repeats)
    expect(() => createLocalNativeCyclePlan(authoring, SCHEDULED)).toThrow(DocumentVersionError)
    try {
      createLocalNativeCyclePlan(authoring, SCHEDULED)
    } catch (error) {
      expect(error).toMatchObject({
        code: "VERSION_NOT_READ",
        version: "goppi.local_native_cycle_plan_authoring.v1",
        remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
      })
    }
    expect(LocalNativeCyclePlanAuthoringSchema.safeParse(authoring).success).toBe(false)
  })
})

describe.each([
  {
    backend: "Docker",
    authoring: (repeats: number, change: Record<string, unknown> = {}) => ({
      ...dockerAuthoringOfVersion(5, repeats),
      ...change,
    }),
    seal: (authoring: unknown, resolved: Parameters<typeof createLocalDockerCyclePlan>[1]) =>
      createLocalDockerCyclePlan(authoring, { ...resolved, forSelfImprovementGate: true }),
    parse: (plan: unknown) => LocalDockerCyclePlanSchema.safeParse(plan),
    parseAuthoring: (authoring: unknown) =>
      LocalDockerCyclePlanAuthoringSchema.safeParse(authoring),
    digest: dockerDigest,
    planSchema: "goppi.local_docker_cycle_plan.v5",
    authoringSchema: "goppi.local_docker_cycle_plan_authoring.v5",
    earlierPlanSchema: "goppi.local_docker_cycle_plan.v3",
  },
  {
    backend: "native",
    authoring: (repeats: number, change: Record<string, unknown> = {}) => ({
      ...nativeAuthoringOfVersion(2, repeats),
      ...change,
    }),
    seal: (authoring: unknown, resolved: Parameters<typeof createLocalNativeCyclePlan>[1]) =>
      createLocalNativeCyclePlan(authoring, { ...resolved, forSelfImprovementGate: true }),
    parse: (plan: unknown) => LocalNativeCyclePlanSchema.safeParse(plan),
    parseAuthoring: (authoring: unknown) =>
      LocalNativeCyclePlanAuthoringSchema.safeParse(authoring),
    digest: nativeDigest,
    planSchema: "goppi.local_native_cycle_plan.v2",
    authoringSchema: "goppi.local_native_cycle_plan_authoring.v2",
    earlierPlanSchema: "goppi.local_native_cycle_plan.v1",
  },
])("$backend plan with a sealed arm schedule", (target) => {
  function sealed(repeats = 2, change: Record<string, unknown> = {}) {
    const plan = target.seal(target.authoring(repeats, change), SCHEDULED)
    const schedule = localPlanArmSchedule(plan)
    if (schedule === undefined) throw new Error("expected a sealed schedule")
    return { plan, schedule }
  }

  it("names the authoring version that goppi points an author to", () => {
    expect([
      SCHEDULED_DOCKER_PLAN_AUTHORING_SCHEMA,
      SCHEDULED_NATIVE_PLAN_AUTHORING_SCHEMA,
    ]).toContain(target.authoringSchema)
  })

  it("seals the schedule from the plan content and the stage cases, with no input from the author", () => {
    // Given, When
    const { plan, schedule } = sealed(2)
    // Then
    expect(plan.schema).toBe(target.planSchema)
    expect(schedule.method).toBe("balanced_first_arm_per_case_v1")
    const {
      content_digest: digest,
      arm_schedule: _schedule,
      ...content
    } = plan as typeof plan & {
      arm_schedule: unknown
    }
    expect(schedule.seed).toBe(calculateArmScheduleSeed(content))
    expect(schedule).toEqual(
      createArmSchedule({ seed: schedule.seed, repeats: 2, stageCases: STAGE_CASES }),
    )
    const { content_digest: _digest, ...payload } = plan
    expect(digest).toBe(target.digest(payload))
    expect(target.parse(plan).success).toBe(true)
    for (const stage of schedule.stages) {
      expect(stage.case_ids).toEqual(STAGE_CASES[stage.stage])
      expect(stage.repeats.map(({ repeat_index }) => repeat_index)).toEqual([0, 1])
      for (const repeat of stage.repeats) {
        const baseline = count(repeat.first_arms, "baseline")
        const candidate = count(repeat.first_arms, "candidate")
        expect(baseline + candidate).toBe(stage.case_ids.length)
        expect(Math.abs(baseline - candidate)).toBe(stage.case_ids.length % 2)
      }
    }
    // The stage with three cases gives the extra case to the other arm in the next repeat.
    const heldOut = schedule.stages[2]?.repeats.map(({ first_arms }) =>
      count(first_arms, "baseline"),
    )
    expect([...(heldOut ?? [])].sort()).toEqual([1, 2])
  })

  it("gives the same plan when the same input is sealed twice", () => {
    const first = sealed(3)
    const second = sealed(3)
    expect(second.plan).toEqual(first.plan)
    expect(canonicalJson(second.plan)).toBe(canonicalJson(first.plan))
  })

  it("gives another seed when a free field changes, and every order stays half and half", () => {
    const first = sealed(1)
    const second = sealed(1, { plan_id: "plan-version-fixture-2" })
    expect(second.schedule.seed).not.toBe(first.schedule.seed)
    expect(second.plan.content_digest).not.toBe(first.plan.content_digest)
    for (const stage of second.schedule.stages)
      for (const repeat of stage.repeats)
        expect(
          Math.abs(count(repeat.first_arms, "baseline") - count(repeat.first_arms, "candidate")),
        ).toBe(stage.case_ids.length % 2)
  })

  it("refuses to seal without the stage cases and refuses a seed or an order from the author", () => {
    let thrown: unknown
    try {
      target.seal(target.authoring(1), RESOLVED_REFERENCES)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ArmScheduleError)
    expect((thrown as ArmScheduleError).code).toBe("ARM_SCHEDULE_CASES_REQUIRED")
    const { schedule } = sealed(1)
    for (const extra of [
      { arm_schedule: schedule },
      { arm_schedule_seed: schedule.seed },
      { seed: "mine" },
      { first_arm: "candidate" },
    ])
      expect(target.parseAuthoring(target.authoring(1, extra)).success).toBe(false)
  })

  it("refuses a stored plan whose order or seed was changed, also with a recalculated digest", () => {
    const { plan, schedule } = sealed(2)
    const { content_digest: _digest, ...payload } = plan
    const reseal = (changed: unknown) =>
      target.parse({ ...(changed as object), content_digest: target.digest(changed) })
    expect(reseal(payload).success).toBe(true)

    // Every case of a stage starts with candidate.
    const allCandidate = JSON.parse(JSON.stringify(payload))
    for (const repeat of allCandidate.arm_schedule.stages[1].repeats)
      repeat.first_arms = repeat.first_arms.map(() => "candidate")
    expect(reseal(allCandidate).success).toBe(false)

    // A whole schedule that is right for another seed, so only the bond to the plan is broken.
    const otherSeed = calculateLengthPrefixedSha256(["chosen by a person"])
    const foreign = {
      ...payload,
      arm_schedule: createArmSchedule({ seed: otherSeed, repeats: 2, stageCases: STAGE_CASES }),
    }
    expect(reseal(foreign).success).toBe(false)

    // A schedule of fewer or more repeats than the plan runs.
    for (const repeats of [1, 3])
      expect(
        reseal({
          ...payload,
          arm_schedule: createArmSchedule({
            seed: schedule.seed,
            repeats,
            stageCases: STAGE_CASES,
          }),
        }).success,
      ).toBe(false)

    // No schedule, or the earlier plan version with one.
    const { arm_schedule: _schedule, ...without } = payload as typeof payload & {
      arm_schedule: unknown
    }
    expect(reseal(without).success).toBe(false)
    expect(target.parse({ ...plan, schema: target.earlierPlanSchema }).success).toBe(false)

    // Other plan content with the old schedule: the seed no longer follows from the content.
    expect(reseal({ ...payload, plan_id: "another-plan" }).success).toBe(false)
  })

  it("seals one repeat, one hundred repeats and a stage of one case", () => {
    expect(sealed(1).schedule.stages.every((stage) => stage.repeats.length === 1)).toBe(true)
    const many = target.seal(target.authoring(100), SCHEDULED)
    expect(localPlanArmSchedule(many)?.stages.every((stage) => stage.repeats.length === 100)).toBe(
      true,
    )
    const small = target.seal(target.authoring(2), {
      ...RESOLVED_REFERENCES,
      stageCases: { same_batch: ["only"], held_in: ["only"], held_out: ["other"] },
    })
    expect(
      localPlanArmSchedule(small)?.stages.map((stage) =>
        stage.repeats.map(({ first_arms }) => first_arms[0]),
      ),
    ).toSatisfy((stages: (string | undefined)[][]) =>
      stages.every((arms) => arms.length === 2 && arms[0] !== arms[1]),
    )
  })

  it("refuses to seal an order with more entries than a plan may hold", () => {
    const cases = Array.from(
      { length: ARM_SCHEDULE_MAX_ENTRIES / 4 + 1 },
      (_, index) => `c${index}`,
    )
    let thrown: unknown
    try {
      target.seal(target.authoring(2), {
        ...RESOLVED_REFERENCES,
        stageCases: { same_batch: cases, held_in: cases, held_out: [] },
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ArmScheduleError)
    expect((thrown as ArmScheduleError).code).toBe("ARM_SCHEDULE_TOO_LARGE")
  })
})

describe("stored plans with an arm schedule", () => {
  it("stores a Docker plan once, reads it back and refuses a changed order", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-scheduled-docker-plan-"))
    try {
      const plan = createLocalDockerCyclePlan(dockerAuthoringOfVersion(5, 2), SCHEDULED)
      await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
      const path = join(root, ".goppi", "docker-plans", `${plan.content_digest.slice(7)}.json`)
      const bytes = await readFile(path, "utf8")
      // Sealing the same input again stores nothing new.
      await storeLocalDockerCyclePlan(
        root,
        createLocalDockerCyclePlan(dockerAuthoringOfVersion(5, 2), SCHEDULED),
        { forSelfImprovementGate: true },
      )
      expect(await readFile(path, "utf8")).toBe(bytes)
      expect(await loadLocalDockerCyclePlan(root, plan.content_digest)).toEqual(plan)
      const changed = JSON.parse(bytes)
      changed.arm_schedule.stages[0].repeats[0].first_arms.fill("baseline")
      await writeFile(path, JSON.stringify(changed))
      await expect(loadLocalDockerCyclePlan(root, plan.content_digest)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("stores a native plan once, reads it back and refuses a changed order", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-scheduled-native-plan-"))
    try {
      const plan = createLocalNativeCyclePlan(nativeAuthoringOfVersion(2, 2), SCHEDULED)
      await storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: true })
      const path = join(root, ".goppi", "native-plans", `${plan.content_digest.slice(7)}.json`)
      const bytes = await readFile(path, "utf8")
      await storeLocalNativeCyclePlan(
        root,
        createLocalNativeCyclePlan(nativeAuthoringOfVersion(2, 2), SCHEDULED),
        { forSelfImprovementGate: true },
      )
      expect(await readFile(path, "utf8")).toBe(bytes)
      expect(await loadLocalNativeCyclePlan(root, plan.content_digest)).toEqual(plan)
      const changed = JSON.parse(bytes)
      changed.arm_schedule.stages[0].repeats[0].first_arms.fill("baseline")
      await writeFile(path, JSON.stringify(changed))
      await expect(loadLocalNativeCyclePlan(root, plan.content_digest)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("lets a Docker plan with a schedule declare the held-out receipt or leave it out", () => {
    const without = createLocalDockerCyclePlan(dockerAuthoringOfVersion(5, 1), SCHEDULED)
    const withReceipt = createLocalDockerCyclePlan(
      { ...dockerAuthoringOfVersion(5, 1), holdout_exposure: { mode: "local_receipt_v1" } },
      SCHEDULED,
    )
    expect(requiresHoldoutExposureReceipt(without)).toBe(false)
    expect(requiresHoldoutExposureReceipt(withReceipt)).toBe(true)
    expect(declaresEvaluationCriteria(without)).toBe(true)
    expect(withReceipt.content_digest).not.toBe(without.content_digest)
    expect(localPlanArmSchedule(withReceipt)?.seed).not.toBe(localPlanArmSchedule(without)?.seed)
  })
})
