import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { initializeProject } from "../../../src/application/init.js"
import { pairedSessionOrder } from "../../../src/application/live-execution/arm-schedule.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { fillLocalExampleApproval } from "../../../src/application/live-execution/example.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { localPlanArmSchedule } from "../../../src/application/live-execution/local-plan.js"
import {
  LocalNativeCyclePlanAuthoringSchema,
  loadLocalNativeCyclePlan,
} from "../../../src/application/live-execution/native-plan.js"
import { loadLocalObservations } from "../../../src/application/live-execution/observation-store.js"
import { LocalProposalImportSpecSchema } from "../../../src/application/live-execution/proposal-import.js"
import { resolveLocalReference } from "../../../src/application/live-execution/references.js"
import { loadLocalRunReservation } from "../../../src/application/live-execution/run-store.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import {
  LocalEvalsetApprovalSpecSchema,
  LocalEvalsetAuthoringSpecSchema,
} from "../../../src/evalset/local-authoring.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { SplitPolicySchema } from "../../../src/evalset/types.js"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"

const roots = new Set<string>()
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

const BASE = ".goppi/examples/local/better"
const PLAN_ALIAS = "synthetic-local-better-proposal-v1-native-plan"
const STAGES = ["same_batch", "held_in", "held_out"] as const

function request(
  root: string,
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args,
    format: "json",
    host: { kind: "pi_extension", trusted: true, has_ui: true },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}

/**
 * The generated native example with two explore cases and one confirm case, sealed through the
 * commands. Every session is a real local process of the example's own programs: no model, no
 * provider, no account. The cases are few because each process takes about a second; the Docker
 * test of the same name runs more cases and more stop points with a scripted executor.
 */
async function project(authoringVersion: 1 | 2, repeats = 1) {
  const root = await mkdtemp(join(tmpdir(), "native-arm-order-"))
  roots.add(root)
  const execute = createLocalDockerCommandPort({
    resolveCredential: async () => {
      throw new Error("the example needs no credential")
    },
    dockerExecutable: "/never-access-docker",
  })
  const service = createApplicationCommandService({
    executeLiveCommand: async () => {
      throw new Error("this fixture runs no live command")
    },
    executeLocalCommand: execute,
  })
  const run = async (command: ApplicationCommandRequest["command"], args: readonly string[]) => {
    const result = await service(request(root, command, args))
    if (result.status !== "success") throw new Error(JSON.stringify(result))
    return result
  }
  await run("init", ["example", "--scenario", "better"])
  await initializeProject(root, "./harness")
  await fillLocalExampleApproval(root, {
    scenario: "better",
    approval: { reviewer_id: "arm-order-test", decided_at: "2026-12-01T00:00:00.000Z" },
  })
  const evalsetPath = join(root, BASE, "evalset-authoring.json")
  const evalset = LocalEvalsetAuthoringSpecSchema.parse(
    JSON.parse(await readFile(evalsetPath, "utf8")),
  )
  const policy = SplitPolicySchema.parse(evalset.split_policy)
  const split = (name: "explore" | "confirm", count: number) =>
    evalset.cases.filter((item) => assignSplit(item.case_id, policy) === name).slice(0, count)
  const cases = [...split("explore", 2), ...split("confirm", 1)]
  if (cases.length !== 3) throw new Error("the example has too few cases for this fixture")
  await writeFile(evalsetPath, JSON.stringify({ ...evalset, cases }))
  const approvalPath = join(root, BASE, "evalset-approval.json")
  const approval = LocalEvalsetApprovalSpecSchema.parse(
    JSON.parse(await readFile(approvalPath, "utf8")),
  )
  await writeFile(
    approvalPath,
    JSON.stringify({ ...approval, case_ids: cases.map((item) => item.case_id) }),
  )
  const proposalPath = join(root, BASE, "proposal-import.json")
  const proposal = LocalProposalImportSpecSchema.parse(
    JSON.parse(await readFile(proposalPath, "utf8")),
  )
  await writeFile(
    proposalPath,
    JSON.stringify({
      ...proposal,
      rollout_budget: { ...proposal.rollout_budget, max_runs: 10 * repeats },
    }),
  )
  const planPath = join(root, BASE, "native-plan-authoring.json")
  const authoring = LocalNativeCyclePlanAuthoringSchema.parse(
    JSON.parse(await readFile(planPath, "utf8")),
  )
  await writeFile(
    planPath,
    JSON.stringify({
      ...authoring,
      schema: `goppi.local_native_cycle_plan_authoring.v${authoringVersion}`,
      repeats,
      measurement_policy: {
        ...authoring.measurement_policy,
        expected_repeats: repeats,
        fixed_horizon: {
          ...MeasurementPolicyV2Schema.parse(authoring.measurement_policy).fixed_horizon,
          minimum_pairs: 1,
          alpha: 0.49,
        },
      },
    }),
  )
  await run("evalset", ["draft", "--spec", `${BASE}/evalset-authoring.json`])
  await run("evalset", [
    "approve",
    "--draft",
    "synthetic-local-better-v1",
    "--spec",
    `${BASE}/evalset-approval.json`,
  ])
  await run("propose", ["import", "--spec", `${BASE}/proposal-import.json`])
  const sealArgs = [
    "plan",
    "seal",
    "--for-self-improvement-gate",
    "--spec",
    `${BASE}/native-plan-authoring.json`,
  ]
  const seal = await run("config", sealArgs)
  const digest = await resolveLocalReference(root, "plan", PLAN_ALIAS)
  const plan = await loadLocalNativeCyclePlan(root, digest)
  const cycle = (alias: string, stopAtSettledAnswer?: number) => {
    let settled = 0
    return runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      runAlias: alias,
      resolveCredential: async () => {
        throw new Error("the example needs no credential")
      },
      ...(stopAtSettledAnswer === undefined
        ? {}
        : {
            onSettledAnswer: () => {
              settled += 1
              if (settled === stopAtSettledAnswer) throw new Error("stop of the test")
            },
          }),
    })
  }
  /** Runner sessions of the stored run in the order of their stored start times. */
  const storedSessions = async (alias: string) => {
    const reservation = await loadLocalRunReservation(root, alias)
    const key = await loadLocalIntegrityKey(root, { create: false })
    const observations = await loadLocalObservations(root, reservation.run_id, key, "native")
    return observations
      .filter((item) => item.operation === "runner")
      .map((item) => ({
        stage: item.stage,
        repeat:
          "repeat_index" in item && typeof item.repeat_index === "number" ? item.repeat_index : 0,
        arm: item.variant,
        caseId: item.case_id,
        attemptId: item.receipt.attempt_id,
        startedAt: item.receipt.observed_started_at,
      }))
      .sort((left, right) => Date.parse(left.startedAt ?? "") - Date.parse(right.startedAt ?? ""))
  }
  const caseIds = {
    same_batch: split("explore", 2).map((item) => item.case_id),
    held_in: split("explore", 2).map((item) => item.case_id),
    held_out: split("confirm", 1).map((item) => item.case_id),
  }
  return { root, run, seal, sealArgs, plan, cycle, storedSessions, caseIds }
}

type Project = Awaited<ReturnType<typeof project>>

/** The sessions of the whole run in the order the sealed plan gives, as `stage:repeat:arm:case`. */
function plannedSessions(fixture: Project, repeats = 1): string[] {
  const schedule = localPlanArmSchedule(fixture.plan)
  return STAGES.flatMap((stage) =>
    Array.from({ length: repeats }, (_, repeat) => repeat).flatMap((repeat) => {
      const sealed = schedule.stages.find((item) => item.stage === stage)
      const firstArms = sealed?.repeats[repeat]?.first_arms
      if (sealed === undefined || firstArms === undefined)
        throw new Error(`missing sealed schedule for ${stage} repeat ${repeat}`)
      return pairedSessionOrder(sealed.case_ids, firstArms).map(
        ({ arm, caseId }) => `${stage}:${repeat}:${arm}:${caseId}`,
      )
    }),
  )
}

function names(sessions: Awaited<ReturnType<Project["storedSessions"]>>): string[] {
  return sessions.map(({ stage, repeat, arm, caseId }) => `${stage}:${repeat}:${arm}:${caseId}`)
}

async function runView(fixture: Project, alias: string) {
  const query = await executeReadQuery(fixture.root, { action: "get_run", run_alias: alias })
  expect(query.status).toBe("success")
  return (query.data as unknown as { view: { arm_order?: unknown } }).view
}

describe("native cycle with a sealed arm schedule", () => {
  it("seals the same plan twice, shows the order when it seals, and runs the sessions in that order", async () => {
    // Given
    const fixture = await project(2)
    const schedule = localPlanArmSchedule(fixture.plan)
    if (schedule === undefined) throw new Error("expected a sealed schedule")
    expect(fixture.plan.schema).toBe("goppi.local_native_cycle_plan.v2")
    expect(schedule.stages.map((stage) => stage.case_ids)).toEqual([
      fixture.caseIds.same_batch,
      fixture.caseIds.held_in,
      fixture.caseIds.held_out,
    ])

    // Sealing the same authoring file again gives the same plan and the same stored bytes.
    const planFile = join(
      fixture.root,
      ".goppi/native-plans",
      `${fixture.plan.content_digest.slice(7)}.json`,
    )
    const bytes = await readFile(planFile, "utf8")
    const resealed = await fixture.run("config", fixture.sealArgs)
    expect(resealed.data).toEqual(fixture.seal.data)
    expect(await readFile(planFile, "utf8")).toBe(bytes)
    expect(await resolveLocalReference(fixture.root, "plan", PLAN_ALIAS)).toBe(
      fixture.plan.content_digest,
    )

    // The seal output names the first arm of every case, as JSON and in sentences.
    expect(fixture.seal.data).toMatchObject({
      plan_digest: fixture.plan.content_digest,
      arm_order: {
        planned: "sealed_first_arm_per_case",
        method: "balanced_first_arm_per_case_v1",
        seed: schedule.seed,
      },
    })
    const sealText = renderApplicationCommand(await fixture.run("config", fixture.sealArgs))
    expect(sealText).toContain(
      "Planned arm order: the two sessions of a case run one after the other",
    )
    for (const stage of STAGES)
      expect(sealText).toContain(`Planned order, ${stage}, repeat 0: baseline first in `)

    // When
    const result = await fixture.cycle("scheduled")

    // Then every runner session started in the planned order: per case, first arm then the other.
    const planned = plannedSessions(fixture)
    expect(planned).toHaveLength(10)
    expect(names(await fixture.storedSessions("scheduled"))).toEqual(planned)
    expect(result.cycle.stage_artifacts.map((item) => item.stage)).toEqual([...STAGES])
    // The result format is the one of a plan without a schedule: the order is not stored in it.
    expect(result.schema).toBe("goppi.local_run_result.v4")
    expect(JSON.stringify(result)).not.toContain("arm_schedule")
    expect(JSON.stringify(result)).not.toContain("first_arm")

    // The run view names the planned order and compares it with the stored start times.
    const view = await runView(fixture, "scheduled")
    expect(view.arm_order).toMatchObject({
      planned: "sealed_first_arm_per_case",
      seed: schedule.seed,
      observed: {
        pairs_in_planned_order: 5,
        pairs_in_other_order: 0,
        pairs_without_two_start_times: 0,
      },
    })
    const heldIn = (view.arm_order as { stages: { stage: string; repeats: unknown[] }[] }).stages[1]
    const sealedHeldIn = schedule.stages[1]
    expect(heldIn).toEqual({
      stage: "held_in",
      cases: 2,
      repeats_total: 1,
      repeats: [
        {
          repeat_index: 0,
          baseline_first_count: 1,
          candidate_first_count: 1,
          baseline_first: sealedHeldIn?.case_ids.filter(
            (_, index) => sealedHeldIn.repeats[0]?.first_arms[index] === "baseline",
          ),
          candidate_first: sealedHeldIn?.case_ids.filter(
            (_, index) => sealedHeldIn.repeats[0]?.first_arms[index] === "candidate",
          ),
        },
      ],
    })
    const showText = renderApplicationCommand(
      await fixture.run("run", ["show", "--run", "scheduled"]),
    )
    expect(showText).toContain(
      "Planned arm order: the two sessions of a case run one after the other",
    )
    expect(showText).toContain(
      "Stored start times: 5 of 5 session pairs with a stored session started in the planned order; 0 started in the other order; 0 have no two start times to compare. A session pair is one case in one stage and repeat.",
    )

    // The report says "planned" and carries the same lines.
    const report = await fixture.run("report", ["--run", "scheduled"])
    const markdown = (report.data as { markdown: string }).markdown
    expect(markdown).toContain("## Planned arm order")
    expect(markdown).toContain(
      `Planned arm order: the two sessions of a case run one after the other, and the sealed schedule names the arm that starts (balanced_first_arm_per_case_v1, seed ${schedule.seed}).`,
    )
    expect(markdown).toContain("Planned order, held_out, repeat 0: baseline first in ")
    expect(markdown).toContain("Stored start times: 5 of 5 session pairs")
    expect((report.data as { arm_order: unknown }).arm_order).toEqual(view.arm_order)
  }, 120_000)

  it("resumes a stopped run in the same order and starts no stored session again", async () => {
    // Given a stop inside the first case (after its first session) and a stop inside the second
    // case of the first stage.
    const fixture = await project(2)
    const planned = plannedSessions(fixture)
    for (const stopAt of [1, 3]) {
      const alias = `stopped-${stopAt}`
      // When the run stops after `stopAt` sessions
      await expect(fixture.cycle(alias, stopAt)).rejects.toThrow("stop of the test")
      const before = await fixture.storedSessions(alias)
      expect(names(before)).toEqual(planned.slice(0, stopAt))
      // and is resumed under the same alias
      const result = await fixture.cycle(alias)
      // Then the stage of the stop ran to its end in the planned order, every session is stored
      // once, and the stored ones were not started again: they keep their attempt and start time.
      const after = await fixture.storedSessions(alias)
      expect(after.length).toBeGreaterThanOrEqual(4)
      expect(names(after)).toEqual(planned.slice(0, after.length))
      expect(new Set(after.map((item) => item.attemptId)).size).toBe(after.length)
      expect(after.slice(0, stopAt)).toEqual(before)
      // Today's resume rule: a stored session has no stored answer, so it is replayed as missing
      // and named in the result. Exactly the sessions stored before the stop are replayed.
      expect([...(result.resume_replays ?? [])].sort()).toEqual(
        before.map((item) => item.attemptId).sort(),
      )
      const view = await runView(fixture, alias)
      expect(view.arm_order).toMatchObject({
        planned: "sealed_first_arm_per_case",
        observed: { pairs_in_other_order: 0, pairs_without_two_start_times: 0 },
      })
    }
  }, 180_000)

  it("gives each repeat its own sealed order", async () => {
    const fixture = await project(2, 2)
    const schedule = localPlanArmSchedule(fixture.plan)
    expect(schedule?.stages.every((stage) => stage.repeats.length === 2)).toBe(true)
    await fixture.cycle("repeated")
    const planned = plannedSessions(fixture, 2)
    expect(planned).toHaveLength(20)
    expect(names(await fixture.storedSessions("repeated"))).toEqual(planned)
    // One confirm case: its first arm changes between the two repeats.
    expect(new Set(schedule?.stages[2]?.repeats.map(({ first_arms }) => first_arms[0])).size).toBe(
      2,
    )
    const view = await runView(fixture, "repeated")
    expect(view.arm_order).toMatchObject({
      observed: { pairs_in_planned_order: 10, pairs_in_other_order: 0 },
    })
  }, 180_000)
})

describe("native cycle refuses removed fixed-order authoring v1", () => {
  it("refuses sealing native authoring v1 with VERSION_NOT_READ", async () => {
    const fixture = await project(2)
    const v1Path = join(fixture.root, ".goppi/examples/local/better/native-plan-authoring-v1.json")
    const v2Authoring = JSON.parse(
      await readFile(
        join(fixture.root, ".goppi/examples/local/better/native-plan-authoring.json"),
        "utf8",
      ),
    ) as Record<string, unknown>
    await writeFile(
      v1Path,
      JSON.stringify({ ...v2Authoring, schema: "goppi.local_native_cycle_plan_authoring.v1" }),
      { mode: 0o600 },
    )
    const execute = createLocalDockerCommandPort({
      resolveCredential: async () => {
        throw new Error("the example needs no credential")
      },
      dockerExecutable: "/never-access-docker",
    })
    const refused = await execute(
      request(fixture.root, "config", [
        "plan",
        "seal",
        "--for-self-improvement-gate",
        "--spec",
        ".goppi/examples/local/better/native-plan-authoring-v1.json",
      ]),
    )
    expect(refused).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
      },
    })
  }, 120_000)
})
