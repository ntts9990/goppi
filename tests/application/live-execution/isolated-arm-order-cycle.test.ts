import { rm } from "node:fs/promises"

import { afterEach, describe, expect, it, vi } from "vitest"
import { pairedSessionOrder } from "../../../src/application/live-execution/arm-schedule.js"
import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { localPlanArmSchedule } from "../../../src/application/live-execution/local-plan.js"
import { loadLocalObservations } from "../../../src/application/live-execution/observation-store.js"
import type { LocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { loadLocalRunReservation } from "../../../src/application/live-execution/run-store.js"
import type { LocalDockerExecutor } from "../../../src/runtime/docker-contracts.js"
import { isolatedCycleProject, isolatedScriptedExecutor } from "./isolated-cycle-fixture.js"

/**
 * The isolated JSON path stores the answer of a session, so a resumed run can grade it. This is
 * the one path where today's rules give a stopped run the result of a run without a stop. The
 * executor is scripted: no container, no model and no provider is used.
 */
const scripted = vi.hoisted(() => ({ executor: undefined as LocalDockerExecutor | undefined }))
vi.mock("../../../src/runtime/docker-executor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/runtime/docker-executor.js")>()
  return {
    ...original,
    createLocalDockerExecutor: (
      ...args: Parameters<typeof original.createLocalDockerExecutor>
    ): LocalDockerExecutor => scripted.executor ?? original.createLocalDockerExecutor(...args),
  }
})

const roots = new Set<string>()
const CYCLE_TIMEOUT_MS = 300_000

afterEach(async () => {
  scripted.executor = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

type Project = Awaited<ReturnType<typeof isolatedCycleProject>>

/** A scripted executor whose `crashAt`th process, counted from 1 over all kinds, never returns. */
function crashingExecutor(crashAt?: number) {
  const inner = isolatedScriptedExecutor({ separateArms: true })
  let processes = 0
  const executor: LocalDockerExecutor = {
    ...inner.executor,
    execute: async (request, options) => {
      processes += 1
      if (processes === crashAt) throw new Error("host crashed")
      return inner.executor.execute(request, options)
    },
  }
  return { executor, calls: inner.calls }
}

async function cycle(project: Project, alias: string): Promise<LocalRunResult> {
  return runLocalDockerCycle({
    forSelfImprovementGate: true,
    projectRoot: project.root,
    plan: project.plan,
    runAlias: alias,
    resolveCredential: async () => ({}),
  })
}

/** Stored processes of a run by attempt ID. */
async function stored(project: Project, alias: string) {
  const reservation = await loadLocalRunReservation(project.root, alias)
  const key = await loadLocalIntegrityKey(project.root, { create: false })
  const observations = await loadLocalObservations(project.root, reservation.run_id, key)
  return new Map(
    observations.map((item) => [
      item.receipt.attempt_id,
      `${item.stage}:${item.variant}:${item.case_id}`,
    ]),
  )
}

/** The sessions of the stages that ran, in the order the sealed plan gives. */
function plannedSessions(project: Project, stages: readonly string[]): string[] {
  const schedule = localPlanArmSchedule(project.plan)
  return schedule.stages
    .filter((sealed) => stages.includes(sealed.stage))
    .flatMap((sealed) => {
      const firstArms = sealed.repeats[0]?.first_arms
      if (firstArms === undefined) throw new Error("missing repeat 0 first arms")
      return pairedSessionOrder(sealed.case_ids, firstArms).map(
        ({ arm, caseId }) => `${sealed.stage}:${arm}:${caseId}`,
      )
    })
}

/** What a run concludes, without the run ID, the times and the digests bound to them. */
function conclusion(result: LocalRunResult) {
  return {
    status: result.cycle.status,
    classification: result.cycle.classification,
    lifecycle_state: result.cycle.lifecycle_state,
    resume_replays: result.resume_replays,
    stages: result.cycle.stage_artifacts.map((artifact) => ({
      stage: artifact.stage,
      status: artifact.status,
      ...(artifact.status === "evaluated"
        ? {
            decision: artifact.decision.classification,
            observations: artifact.measurement_receipt.observations,
            accounting: artifact.measurement_receipt.accounting,
            missingness: artifact.measurement_receipt.missingness_sensitivity,
          }
        : {}),
    })),
  }
}

describe("isolated JSON Docker cycle with a sealed arm order", () => {
  it(
    "runs the sessions in the sealed order and gives a stopped run the result of a run without a stop",
    async () => {
      // Given a plan of authoring version 5 and a verifier that passes only the candidate
      const project = await isolatedCycleProject({ caseCount: 6, repeats: 1, armSchedule: true })
      roots.add(project.root)
      const whole = crashingExecutor()
      scripted.executor = whole.executor
      const reference = await cycle(project, "no-stop")
      const names = await stored(project, "no-stop")
      const stages = reference.cycle.stage_artifacts.map((artifact) => artifact.stage)
      const planned = plannedSessions(project, stages)
      expect(stages.length).toBeGreaterThanOrEqual(2)
      expect(whole.calls.runner.map((attemptId) => names.get(attemptId))).toEqual(planned)
      expect(reference.resume_replays).toBeUndefined()
      // One stage is ten sessions, then five answers and five grades for each arm. The stops
      // are: inside the first case, between two cases, inside the answers and the grades of the
      // first arm, inside the grades of the second arm, and inside a case of the next stage.
      for (const crashAt of [2, 3, 12, 18, 27, 32]) {
        const alias = `stop-${crashAt}`
        const first = crashingExecutor(crashAt)
        scripted.executor = first.executor
        // When
        await expect(cycle(project, alias)).rejects.toThrow("host crashed")
        const second = crashingExecutor()
        scripted.executor = second.executor
        const resumed = await cycle(project, alias)
        // Then: no process of any kind runs twice,
        for (const kind of ["runner", "producer", "scorer"] as const) {
          const ran = [...first.calls[kind], ...second.calls[kind]]
          expect(new Set(ran).size, `${kind} at ${crashAt}`).toBe(ran.length)
          expect(ran).toHaveLength(whole.calls[kind].length)
        }
        // the sessions of both processes together are the sealed order,
        const after = await stored(project, alias)
        expect(
          [...first.calls.runner, ...second.calls.runner].map((attemptId) => after.get(attemptId)),
          `order at ${crashAt}`,
        ).toEqual(planned)
        // and the conclusion is the one of the run without a stop, with no replayed session.
        expect(conclusion(resumed), `conclusion at ${crashAt}`).toEqual(conclusion(reference))
      }
    },
    CYCLE_TIMEOUT_MS,
  )
})
