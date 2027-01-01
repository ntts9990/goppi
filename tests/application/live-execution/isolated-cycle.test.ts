import { readdir, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import * as fixedProgramVersion from "../../../src/application/live-execution/fixed-program-version.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import type { LocalDockerExecutor } from "../../../src/runtime/docker-contracts.js"
import { isolatedCycleProject, isolatedScriptedExecutor } from "./isolated-cycle-fixture.js"

const scripted = vi.hoisted(() => ({ executor: undefined as LocalDockerExecutor | undefined }))
const stageStoreCrash = vi.hoisted(() => ({
  afterPut: undefined as ((stage: string) => void) | undefined,
}))
vi.mock("../../../src/runtime/docker-executor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/runtime/docker-executor.js")>()
  return {
    ...original,
    createLocalDockerExecutor: (
      ...args: Parameters<typeof original.createLocalDockerExecutor>
    ): LocalDockerExecutor => scripted.executor ?? original.createLocalDockerExecutor(...args),
  }
})
vi.mock("../../../src/application/live-execution/stage-store.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../src/application/live-execution/stage-store.js")>()
  return {
    ...original,
    createLocalStageStore: (input: Parameters<typeof original.createLocalStageStore>[0]) => {
      const store = original.createLocalStageStore(input)
      return {
        ...store,
        artifactStore: {
          ...store.artifactStore,
          async put(artifact: Parameters<typeof store.artifactStore.put>[0]) {
            await store.artifactStore.put(artifact)
            stageStoreCrash.afterPut?.(artifact.stage)
          },
        },
      }
    },
  }
})

const roots = new Set<string>()
const CYCLE_TIMEOUT_MS = 60_000

afterEach(async () => {
  scripted.executor = undefined
  stageStoreCrash.afterPut = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("whole isolated JSON Docker cycles", () => {
  it(
    "stores the completed stages and measurements, then replays without new execution",
    async () => {
      const project = await isolatedCycleProject({ caseCount: 6, repeats: 1 })
      roots.add(project.root)
      const runner = isolatedScriptedExecutor()
      scripted.executor = runner.executor
      const toRecord = vi.spyOn(fixedProgramVersion, "fixedProgramVersionToRecord")

      const result = await runLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "isolated-complete",
        resolveCredential: async () => ({}),
      })
      // The run's version is chosen from its approved cases, whose candidate calls start the
      // fixed producer even under a runner that is no fixed program.
      expect(toRecord).toHaveBeenCalledTimes(1)
      const [recorded] = toRecord.mock.calls[0] ?? []
      expect(recorded?.backend).toBe("docker")
      expect(recorded?.cases.length).toBe(6)
      expect(recorded?.cases.every((item) => item.candidate_call_digest !== undefined)).toBe(true)
      toRecord.mockRestore()

      expect(result.cycle.stage_artifacts.length).toBeGreaterThan(0)
      expect(
        result.cycle.stage_artifacts.every((artifact) => artifact.status === "evaluated"),
      ).toBe(true)
      expect(runner.calls.runner.length).toBeGreaterThan(0)
      expect(runner.calls.producer).toHaveLength(runner.calls.runner.length)
      expect(runner.calls.scorer).toHaveLength(runner.calls.runner.length)
      await expect(
        readdir(join(project.root, ".goppi/evidence/measurements")),
      ).resolves.toHaveLength(result.cycle.stage_artifacts.length)
      const key = await loadLocalIntegrityKey(project.root, { create: false })
      await expect(loadLocalRunResult(project.root, "isolated-complete", key)).resolves.toEqual(
        result,
      )

      const callsBeforeReplay = {
        runner: [...runner.calls.runner],
        producer: [...runner.calls.producer],
        scorer: [...runner.calls.scorer],
      }
      const resolveCredential = vi.fn(async () => {
        throw new Error("sealed replay exposed a model credential")
      })
      await expect(
        runLocalDockerCycle({
          forSelfImprovementGate: true,
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "isolated-complete",
          resolveCredential,
          dockerExecutable: "/missing-docker-on-sealed-replay",
        }),
      ).resolves.toEqual(result)
      expect(resolveCredential).not.toHaveBeenCalled()
      expect(runner.calls).toEqual(callsBeforeReplay)
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "refuses an over-cap read allowance before execution, credentials, or held-out exposure",
    async () => {
      const project = await isolatedCycleProject({
        caseCount: 25,
        repeats: 100,
        holdoutExposure: true,
      })
      roots.add(project.root)
      const runner = isolatedScriptedExecutor()
      scripted.executor = runner.executor
      const resolveCredential = vi.fn(async () => ({ MODEL_API_KEY: "must-not-be-read" }))

      await expect(
        runLocalDockerCycle({
          forSelfImprovementGate: true,
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "isolated-over-cap",
          resolveCredential,
        }),
      ).rejects.toThrow("ISOLATED_EVIDENCE_READ_BUDGET_UNSUPPORTED")

      expect(runner.calls).toEqual({ runner: [], producer: [], scorer: [] })
      expect(resolveCredential).not.toHaveBeenCalled()
      await expect(readdir(join(project.root, ".goppi/holdout-exposures"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "resumes after one published stage without re-running recorded isolated attempts",
    async () => {
      const project = await isolatedCycleProject({ caseCount: 6, repeats: 1 })
      roots.add(project.root)
      const runner = isolatedScriptedExecutor()
      scripted.executor = runner.executor
      stageStoreCrash.afterPut = (stage) => {
        if (stage === "same_batch") throw new Error("synthetic crash after stage publication")
      }

      await expect(
        runLocalDockerCycle({
          forSelfImprovementGate: true,
          projectRoot: project.root,
          plan: project.plan,
          runAlias: "isolated-resume",
          resolveCredential: async () => ({}),
        }),
      ).rejects.toThrow("synthetic crash after stage publication")
      const completedBeforeCrash = {
        producer: [...runner.calls.producer],
        scorer: [...runner.calls.scorer],
      }
      expect(completedBeforeCrash.producer.length).toBeGreaterThan(0)
      expect(completedBeforeCrash.scorer).toHaveLength(completedBeforeCrash.producer.length)

      stageStoreCrash.afterPut = undefined
      const resumed = await runLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "isolated-resume",
        resolveCredential: async () => ({}),
      })

      expect(resumed.cycle.stage_artifacts.length).toBeGreaterThan(0)
      expect(runner.calls.producer.slice(0, completedBeforeCrash.producer.length)).toEqual(
        completedBeforeCrash.producer,
      )
      expect(runner.calls.scorer.slice(0, completedBeforeCrash.scorer.length)).toEqual(
        completedBeforeCrash.scorer,
      )
      expect(new Set(runner.calls.producer).size).toBe(runner.calls.producer.length)
      expect(new Set(runner.calls.scorer).size).toBe(runner.calls.scorer.length)
    },
    CYCLE_TIMEOUT_MS,
  )
})
