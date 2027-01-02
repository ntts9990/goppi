import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../src/runtime/docker-executor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/runtime/docker-executor.js")>()
  return {
    ...original,
    createLocalDockerExecutor: (
      ...args: Parameters<typeof original.createLocalDockerExecutor>
    ): LocalDockerExecutor => scripted.executor ?? original.createLocalDockerExecutor(...args),
  }
})

import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import {
  admitHoldoutExposure,
  verifyHoldoutExposureBinding,
} from "../../../src/application/live-execution/holdout-exposure.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { createLocalNativeCyclePlan } from "../../../src/application/live-execution/native-plan.js"
import type { LocalDockerCyclePlan } from "../../../src/application/live-execution/plan.js"
import { verifyLocalRepeatedEvidence } from "../../../src/application/live-execution/repeat-replay.js"
import {
  type LocalReceiptObservation,
  type LocalRunReservation,
  type LocalRunResult,
  loadLocalRunResult,
} from "../../../src/application/live-execution/run-store.js"
import {
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
} from "../../../src/runtime/docker-contracts.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import { exposureCases, receiptFile, runDigest } from "./holdout-exposure-fixtures.js"
import { isolatedCycleProject, isolatedScriptedExecutor } from "./isolated-cycle-fixture.js"
import {
  defaultFixtureStageCases,
  evidencePathFor,
  FIXTURE_KEY,
  type FixtureCycle,
  type FixturePlanSchema,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
  storeFixturePlan,
} from "./stored-run-fixtures.js"

const roots = new Set<string>()
const scripted = vi.hoisted(() => ({ executor: undefined as LocalDockerExecutor | undefined }))
const CYCLE_TIMEOUT_MS = 60_000

afterEach(async () => {
  scripted.executor = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("local run result v3", () => {
  it(
    "enforces the v4 reservation holdout contract during repeat reverification",
    async () => {
      const required = await plannedRun({ plan: "v5-receipt", repeats: 1 })
      const requiredReceipt = await publishReceipt(required)
      const stored = await publishHistoricalLocalRunResult(
        required.root,
        resultInput(required, {
          status: "recorded",
          receipt_digest: requiredReceipt.content_digest,
        }),
        FIXTURE_KEY,
      )
      const v4 = v4Result(stored, "prohibited")

      await expect(
        verifyLocalRepeatedEvidence(required.root, v4, {}, required.plan),
      ).rejects.toThrow("LOCAL_REPEAT_PLAN_MISMATCH")

      const prohibited = await completedRun({ holdoutExposure: false, alias: "holdout-prohibited" })
      await expect(
        verifyLocalRepeatedEvidence(
          prohibited.root,
          v4Result(prohibited.result, "prohibited"),
          {},
          prohibited.plan,
        ),
      ).resolves.toBeUndefined()
    },
    CYCLE_TIMEOUT_MS,
  )

  it(
    "reverifies a persisted single-repeat v4 result with authenticated primary evidence",
    async () => {
      const run = await completedRun({ holdoutExposure: true, alias: "holdout-authenticated" })
      const key = await loadLocalIntegrityKey(run.root, { create: false })
      const stored = await loadLocalRunResult(run.root, "holdout-authenticated", key)

      expect(stored).toEqual(run.result)
      await expect(verifyLocalRepeatedEvidence(run.root, stored)).resolves.toBeUndefined()
    },
    CYCLE_TIMEOUT_MS,
  )

  it("fails closed on a historical repeated result without repeat bundles", async () => {
    const run = await plannedRun({ plan: "v5-receipt", repeats: 2 })
    const receipt = await publishReceipt(run)
    await publishHistoricalLocalRunResult(
      run.root,
      resultInput(run, { status: "recorded", receipt_digest: receipt.content_digest }),
      FIXTURE_KEY,
    )

    // Without one repeat's persisted bundle the shared reader cannot reopen the evidence.
    const stage = run.cycle.stage_artifacts.find((artifact) => artifact.status === "evaluated")
    if (stage?.status !== "evaluated") throw new Error("fixture has no evaluated stage")
    const attestation = stage.execution_attestation
    if (attestation.schema !== "goppi.stage_execution_attestation.v2")
      throw new Error("expected a repeated attestation")
    const second = attestation.repeats[1]
    if (second === undefined) throw new Error("expected a second repeat")
    await rm(join(run.root, evidencePathFor(second.candidate.evidence_digest)))
    await expect(
      loadLocalRunResult(run.root, run.reservation.alias, FIXTURE_KEY),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED" })
  })

  it("reverifies repeated v4 evidence with and without holdout exposure identically", async () => {
    const withReceipt = await plannedRun({ plan: "v5-receipt", repeats: 2 })
    const receipt = await publishReceipt(withReceipt)
    const withReceiptResult = await publishHistoricalLocalRunResult(
      withReceipt.root,
      resultInput(withReceipt, { status: "recorded", receipt_digest: receipt.content_digest }),
      FIXTURE_KEY,
    )
    const withoutReceipt = await plannedRun({ plan: "v5", repeats: 2 })
    const withoutReceiptResult = await publishHistoricalLocalRunResult(
      withoutReceipt.root,
      { schema: "goppi.local_run_result.v4", ...commonInput(withoutReceipt) },
      FIXTURE_KEY,
    )

    // Fixture cycles keep their approved bundle in memory, so full reverification
    // reaches the approved-evalset read in both plans and fails identically.
    const withFailure = await verifyLocalRepeatedEvidence(
      withReceipt.root,
      withReceiptResult,
    ).catch(errorCode)
    const withoutFailure = await verifyLocalRepeatedEvidence(
      withoutReceipt.root,
      withoutReceiptResult,
    ).catch(errorCode)
    expect(withFailure).toBe(withoutFailure)
    expect(withFailure).not.toBe("no_error")
  })

  it.each([1, 2])(
    "rejects mismatched preloaded plans for a %i-repeat v3 result without rereading storage",
    async (repeats) => {
      const run = await plannedRun({ plan: "v5-receipt", repeats })
      const receipt = await publishReceipt(run)
      const stored = await publishHistoricalLocalRunResult(
        run.root,
        resultInput(run, { status: "recorded", receipt_digest: receipt.content_digest }),
        FIXTURE_KEY,
      )
      await rm(join(run.root, ".goppi/docker-plans", `${run.plan.content_digest.slice(7)}.json`))

      await expect(
        verifyLocalRepeatedEvidence(
          run.root,
          stored,
          {},
          {
            ...run.plan,
            content_digest: runDigest("wrong-loaded-plan"),
          },
        ),
      ).rejects.toThrow("LOCAL_REPEAT_PLAN_MISMATCH")

      const { content_digest: _gateDigest, ...gatePolicy } = run.plan.gate_policy
      const nativePlan = createLocalNativeCyclePlan(
        {
          schema: "goppi.local_native_cycle_plan_authoring.v2",
          backend: "native",
          plan_id: `wrong-backend-${repeats}`,
          approved_draft: "approved-cases",
          proposal: "candidate-edit",
          runner: {
            profile: "deterministic_node_conformance",
            executable: { path: process.execPath, content_digest: runDigest("executable") },
            profile_identity_digest: runDigest("runner-profile"),
            ordinary_environment_names: [],
            credential_environment_names: [],
          },
          verifier: {
            executable: { path: process.execPath, content_digest: runDigest("verifier") },
            profile_identity_digest: runDigest("verifier-profile"),
            argv: ["-e", "process.exit(0)"],
            protocol: "json_stdio_v2",
          },
          resources: {
            workload_timeout_ms: 10_000,
            termination_grace_ms: 100,
            stdout_bytes: 65_536,
            stderr_bytes: 65_536,
          },
          repeats,
          measurement_policy: run.plan.measurement_policy,
          gate_policy: gatePolicy,
          holdout_exposure: { mode: "local_receipt_v1" },
        },
        {
          forSelfImprovementGate: true,
          approvedDraftDigest: run.plan.approved_draft,
          proposalDigest: run.plan.proposal,
          stageCases: defaultFixtureStageCases(),
        },
      )
      await expect(
        verifyLocalRepeatedEvidence(
          run.root,
          stored,
          {},
          {
            ...nativePlan,
            content_digest: stored.reservation.plan_digest,
          },
        ),
      ).rejects.toThrow("LOCAL_REPEAT_PLAN_MISMATCH")
    },
  )

  it.each([
    ["a single-repeat cycle with a repeated observation", 1, [observation("v2", 0)]],
    ["a repeated cycle with a single-repeat observation", 2, [observation("v1")]],
    ["a repeated observation outside the planned repeats", 2, [observation("v2", 2)]],
  ] as const)("rejects %s", async (_label, repeats, observations) => {
    const run = await plannedRun({ plan: "v5-receipt", repeats, pauseAfterStage: "same_batch" })

    await expect(
      publishHistoricalLocalRunResult(
        run.root,
        resultInput(run, { status: "not_reached" }, observations),
        FIXTURE_KEY,
      ),
    ).rejects.toThrow("result observations must match the cycle")
  })

  it("rejects held-out evidence without a recorded receipt", async () => {
    const run = await plannedRun({ plan: "v5-receipt", repeats: 1 })

    await expect(
      publishHistoricalLocalRunResult(
        run.root,
        resultInput(run, { status: "not_reached" }),
        FIXTURE_KEY,
      ),
    ).rejects.toThrow("held-out evidence requires a recorded receipt")
  })

  it("accepts not_reached only while the held-out stage never ran and no receipt exists", async () => {
    const run = await plannedRun({ plan: "v5-receipt", repeats: 1, pauseAfterStage: "same_batch" })
    expect(run.cycle).toMatchObject({ status: "paused", next_stage: "held_in" })
    const bindingInput = {
      binding: { status: "not_reached" as const },
      run_id: run.cycle.run_id,
      plan_digest: run.reservation.plan_digest,
      execution_identity_digest: run.reservation.execution_identity_digest,
      baseline_snapshot_digest: run.reservation.baseline_snapshot_digest,
      candidate_snapshot_digest: run.reservation.candidate_snapshot_digest,
      planned_repeats: run.plan.repeats,
    }
    await expect(verifyHoldoutExposureBinding(run.root, bindingInput, FIXTURE_KEY)).resolves.toBe(
      undefined,
    )

    await publishReceipt(run)

    await expect(
      verifyHoldoutExposureBinding(run.root, bindingInput, FIXTURE_KEY),
    ).rejects.toMatchObject({ code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID" })
  })

  it("refuses to load historical not_reached after a receipt was published", async () => {
    const run = await plannedRun({ plan: "v5-receipt", repeats: 1, pauseAfterStage: "same_batch" })
    await publishReceipt(run)

    await publishHistoricalLocalRunResult(
      run.root,
      resultInput(run, { status: "not_reached" }),
      FIXTURE_KEY,
    )
    await expect(
      loadLocalRunResult(run.root, run.reservation.alias, FIXTURE_KEY),
    ).rejects.toMatchObject({ code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID" })
  })

  it("refuses to load a historical binding that names a different receipt digest", async () => {
    const run = await plannedRun({ plan: "v5-receipt", repeats: 1 })
    await publishReceipt(run)

    await publishHistoricalLocalRunResult(
      run.root,
      resultInput(run, { status: "recorded", receipt_digest: runDigest("other") }),
      FIXTURE_KEY,
    )
    await expect(
      loadLocalRunResult(run.root, run.reservation.alias, FIXTURE_KEY),
    ).rejects.toMatchObject({ code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID" })
  })

  it.each(["deleted", "tampered", "substituted"] as const)(
    "rejects load of a result whose self receipt was %s, without executing",
    async (damage) => {
      const run = await plannedRun({ plan: "v5-receipt", repeats: 1 })
      const receipt = await publishReceipt(run)
      await publishHistoricalLocalRunResult(
        run.root,
        resultInput(run, { status: "recorded", receipt_digest: receipt.content_digest }),
        FIXTURE_KEY,
      )
      const path = receiptFile(run.root, run.cycle.run_id)
      if (damage === "deleted") await rm(path)
      if (damage === "tampered")
        await writeFile(path, (await readFile(path, "utf8")).replace('"held_out"', '"held_in"'))
      if (damage === "substituted") {
        const other = await admitHoldoutExposure({
          projectRoot: run.root,
          key: FIXTURE_KEY,
          identity: { ...receiptIdentity(run), run_id: runDigest("donor") },
          cases: exposureCases(2),
        })
        await writeFile(path, await readFile(receiptFile(run.root, other.run_id)))
      }

      await expect(
        loadLocalRunResult(run.root, run.reservation.alias, FIXTURE_KEY),
      ).rejects.toMatchObject({ code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID" })
    },
  )

  it.each([
    ["a non-receipt plan", "v5", 1],
    ["a plan with a different repeat form", "v5-receipt", 2],
  ] as const)(
    "rejects a v3 result reserved against %s during evidence reverification",
    async (_label, planSchema, planRepeats) => {
      const run = await plannedRun({ plan: "v5-receipt", repeats: 1 })
      const other = await storeFixturePlan(run.root, fixtureAuthoring(planSchema, planRepeats))
      const reservation = await reserveFixtureRun(run.root, other, run.cycle, "mismatched-plan")
      const mismatched = { ...run, plan: other, reservation }
      // The receipt matches the stored single-repeat cycle, so only the plan check can object.
      const receipt = await publishReceipt(mismatched, { planned_repeats: 1 })
      const stored = await publishHistoricalLocalRunResult(
        run.root,
        resultInput(mismatched, { status: "recorded", receipt_digest: receipt.content_digest }),
        FIXTURE_KEY,
      )

      await expect(verifyLocalRepeatedEvidence(run.root, stored)).rejects.toThrow(
        "LOCAL_REPEAT_PLAN_MISMATCH",
      )
    },
  )

  it("refuses to load a historical receipt whose planned repeats differ", async () => {
    const run = await plannedRun({ plan: "v5-receipt", repeats: 1 })
    const receipt = await publishReceipt(run, { planned_repeats: 2 })

    await publishHistoricalLocalRunResult(
      run.root,
      resultInput(run, { status: "recorded", receipt_digest: receipt.content_digest }),
      FIXTURE_KEY,
    )
    await expect(
      loadLocalRunResult(run.root, run.reservation.alias, FIXTURE_KEY),
    ).rejects.toMatchObject({ code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID" })
  })
})

type PlannedRun = Readonly<{
  root: string
  plan: LocalDockerCyclePlan
  cycle: FixtureCycle
  reservation: LocalRunReservation
}>

async function plannedRun(options: {
  readonly plan: FixturePlanSchema
  readonly repeats: number
  readonly pauseAfterStage?: "same_batch"
}): Promise<PlannedRun> {
  const root = await mkdtemp(join(tmpdir(), "goppi-holdout-result-"))
  roots.add(root)
  const { plan, cycle } = await runFixtureCycle(
    root,
    fixtureAuthoring(options.plan, options.repeats),
    options.pauseAfterStage === undefined ? {} : { pauseAfterStage: options.pauseAfterStage },
  )
  const reservation = await reserveFixtureRun(
    root,
    plan,
    cycle,
    `result-${options.plan}-${options.repeats}`,
  )
  return { root, plan, cycle, reservation }
}

async function completedRun(options: {
  readonly holdoutExposure: boolean
  readonly alias: string
}) {
  const project = await isolatedCycleProject({
    caseCount: 6,
    repeats: 1,
    holdoutExposure: options.holdoutExposure,
  })
  roots.add(project.root)
  scripted.executor = isolatedScriptedExecutor().executor
  const result = await runLocalDockerCycle({
    forSelfImprovementGate: true,
    projectRoot: project.root,
    plan: project.plan,
    runAlias: options.alias,
    resolveCredential: async () => ({}),
  })
  return { root: project.root, plan: project.plan, result }
}

function receiptIdentity(run: PlannedRun) {
  return {
    run_id: run.cycle.run_id,
    plan_digest: run.reservation.plan_digest,
    execution_identity_digest: run.reservation.execution_identity_digest,
    approved_draft_digest: run.plan.approved_draft,
    evalset_digest: runDigest("evalset"),
    assignment_digest: runDigest("assignment"),
    baseline_snapshot_digest: run.reservation.baseline_snapshot_digest,
    candidate_snapshot_digest: run.reservation.candidate_snapshot_digest,
    planned_repeats: run.plan.repeats,
  }
}

function publishReceipt(run: PlannedRun, overrides: Readonly<{ planned_repeats?: number }> = {}) {
  return admitHoldoutExposure({
    projectRoot: run.root,
    key: FIXTURE_KEY,
    identity: { ...receiptIdentity(run), ...overrides },
    cases: exposureCases(2),
  })
}

function commonInput(run: PlannedRun, observations: readonly LocalReceiptObservation[] = []) {
  return {
    reservation: run.reservation,
    cycle: run.cycle,
    profile: "synthetic_conformance" as const,
    observations,
  }
}

function resultInput(
  run: PlannedRun,
  holdoutExposure: { status: "not_reached" } | { status: "recorded"; receipt_digest: string },
  observations: readonly LocalReceiptObservation[] = [],
) {
  return {
    schema: "goppi.local_run_result.v3" as const,
    ...commonInput(run, observations),
    holdout_exposure: holdoutExposure,
  }
}

function observation(version: "v1" | "v2", repeatIndex = 0): LocalReceiptObservation {
  const digest = `sha256:${"a".repeat(64)}`
  const base = {
    stage: "same_batch" as const,
    variant: "baseline" as const,
    case_id: "case-1",
    operation: "runner" as const,
    receipt: sealDockerProcessReceipt({
      schema: "goppi.docker_process_receipt.v1",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: "a".repeat(64),
      request_digest: digest,
      image_repo_digest: `node@${digest}`,
      image_id: digest,
      platform: "linux",
      architecture: "amd64",
      container_id: null,
      termination_reason: "completed",
      exit_code: 0,
      oom_killed: false,
      output_available: true,
      stdout_digest: digest,
      stderr_digest: digest,
      observed_started_at: "2026-09-12T00:00:00.000Z",
      observed_finished_at: "2026-09-12T00:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
  return version === "v1"
    ? base
    : {
        ...base,
        schema: "goppi.local_process_observation.v2",
        repeat_index: repeatIndex,
        repeat_run_id: digest,
      }
}

function errorCode(cause: unknown): string {
  if (cause instanceof Error && "code" in cause && typeof cause.code === "string") return cause.code
  return cause instanceof Error ? cause.message : "no_error"
}

function v4Result(
  result: LocalRunResult,
  holdoutExposure: "required" | "prohibited",
): LocalRunResult {
  return {
    ...result,
    schema: "goppi.local_run_result.v4",
    backend: result.reservation.backend ?? "docker",
    reservation: {
      ...result.reservation,
      schema: "goppi.local_run_reservation.v3",
      backend: result.reservation.backend ?? "docker",
      result_contract: {
        schema: "goppi.local_run_result.v4",
        holdout_exposure: holdoutExposure,
      },
    },
    ...(holdoutExposure === "required"
      ? { holdout_exposure: "holdout_exposure" in result ? result.holdout_exposure : undefined }
      : { holdout_exposure: undefined }),
  } as unknown as LocalRunResult
}
