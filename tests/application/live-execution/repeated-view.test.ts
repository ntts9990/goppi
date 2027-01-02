import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"

vi.mock("../../../src/application/live-execution/repeat-replay.js", () => ({
  findCandidateCodeFailureClaimInLocalRunEvidence: vi.fn(async () => false),
  verifyLocalRepeatedEvidence: vi.fn(async () => undefined),
  verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim: vi.fn(async () => false),
}))

import { parseStageExecution } from "../../../src/application/cycle/boundaries.js"
import { runManualCycle } from "../../../src/application/cycle/service.js"
import { initLocalExample } from "../../../src/application/live-execution/example.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import {
  type LocalRunReservation,
  loadLocalRunResult,
} from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { calculateVerifierEvidenceDigest } from "../../../src/binding/verifier-evidence-digest.js"
import type { ApprovedEvalsetBundle } from "../../../src/evalset/storage.js"
import { sealStageExecutionAttestation } from "../../../src/measurement/receipts.js"
import {
  buildStageRepeatRegistry,
  calculateRepeatRunId,
  calculateRepeatSetDigest,
} from "../../../src/measurement/repeat-evidence.js"
import { completedStage, createFixture } from "../cycle-fixtures.js"
import { runBundle } from "../cycle-verifier-fixtures.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./historical-run-artifacts.js"
import { defaultFixtureStageCases } from "./stored-run-fixtures.js"

const KEY = new Uint8Array(32).fill(7)
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("repeated local run view", () => {
  it.each([
    {
      label: "later repeat missing",
      missingRepeat: 1,
      classification: "screened",
      observedChange: "unchanged",
      primaryMissing: 0,
    },
    {
      label: "primary repeat missing",
      missingRepeat: 0,
      classification: "incomplete",
      observedChange: "incomplete",
      primaryMissing: 1,
    },
  ] as const)(
    "keeps primary inference authoritative when $label",
    async ({ missingRepeat, classification, observedChange, primaryMissing }) => {
      const fixture = await storedRepeatedResult(missingRepeat)

      const view = await localRunView(fixture.root, fixture.result, "report")

      expect(view).toMatchObject({
        schema: "goppi.local_run_view.v6",
        classification,
        observed_change: observedChange,
        accounting: { missing: primaryMissing },
        repeat_accounting: {
          runs_per_task: 2,
          planned_primary_pairs: 4,
          primary_complete_pairs: 4 - primaryMissing,
          all_complete_pairs: 7,
          missing_units: { total: 1, candidate: 1 },
        },
      })
    },
  )

  it.each([1, 2] as const)(
    "returns authenticated declared criteria for a stored %i-repeat result",
    async (repeats) => {
      const fixture = await storedResult({ repeats, declared: true })

      const view = await localRunView(fixture.root, fixture.result, "report")

      expect(view).toMatchObject({
        schema: "goppi.local_run_view.v6",
        criteria: {
          primary_metric: "paired_binary_task_success_rate",
          minimum_meaningful_improvement: 0.05,
          non_inferiority_margin: 0.1,
          alpha: 0.05,
          method: "paired_binary_score_v1",
          measurement_policy_digest: fixture.plan.measurement_policy_digest,
        },
      })
      expect(view.markdown).toContain("## Declared evaluation criteria")
      expect(view.markdown).toContain(`Policy: ${fixture.plan.measurement_policy_digest}`)
      if (repeats === 2) {
        expect(view).toMatchObject({ repeat_accounting: { runs_per_task: 2 } })
      } else {
        expect(view).not.toHaveProperty("repeat_accounting")
      }
    },
  )

  it("rejects an authenticated result whose stage receipt uses a different declared policy", async () => {
    const fixture = await storedResult({
      repeats: 1,
      declared: true,
      stagePolicyMismatch: true,
    })

    await expect(localRunView(fixture.root, fixture.result, "report")).rejects.toThrow(
      "LOCAL_DECLARED_POLICY_MISMATCH",
    )
  })
})

async function storedRepeatedResult(missingRepeat: 0 | 1) {
  return storedResult({ repeats: 2, missingRepeat })
}

async function storedResult(options: {
  readonly repeats: 1 | 2
  readonly declared?: boolean
  readonly missingRepeat?: 0 | 1
  readonly stagePolicyMismatch?: boolean
}) {
  const root = await mkdtemp(join(tmpdir(), `goppi-repeated-view-${options.repeats}-`))
  roots.add(root)
  const cycleFixture = createFixture(root)
  const paths = (
    await initLocalExample(root, { scenario: options.declared ? "policy-better" : "better" })
  ).paths
  const authoring = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
  const plan = await storeLocalDockerCyclePlan(
    root,
    createLocalDockerCyclePlan(
      {
        ...authoring,
        schema: "goppi.local_docker_cycle_plan_authoring.v5",
        repeats: options.repeats,
        measurement_policy: {
          ...authoring.measurement_policy,
          expected_repeats: options.repeats,
          fixed_horizon: {
            ...MeasurementPolicyV2Schema.parse(authoring.measurement_policy).fixed_horizon,
            minimum_pairs: 1,
          },
        },
      },
      {
        forSelfImprovementGate: true,
        approvedDraftDigest: cycleFixture.input.approved_draft_digest,
        proposalDigest: cycleFixture.input.patch.content_digest,
        stageCases: defaultFixtureStageCases(),
      },
    ),
    { forSelfImprovementGate: true },
  )
  if (plan.schema !== "goppi.local_docker_cycle_plan.v5") {
    throw new Error("unexpected plan schema")
  }
  const measurementPolicy = options.stagePolicyMismatch
    ? {
        ...MeasurementPolicyV2Schema.parse(plan.measurement_policy),
        fixed_horizon: {
          ...MeasurementPolicyV2Schema.parse(plan.measurement_policy).fixed_horizon,
          minimum_meaningful_improvement: 0.06,
        },
      }
    : MeasurementPolicyV2Schema.parse(plan.measurement_policy)
  const cycle = await runManualCycle(
    { ...cycleFixture.input, pause_after_stage: "same_batch" },
    {
      ...cycleFixture.ports,
      context: {
        ...cycleFixture.ports.context,
        measurementPolicy,
        gatePolicy: plan.gate_policy,
      },
      executeStage: async (request) => {
        const completed = completedStage(request.stage, request.run_id)
        if (options.repeats === 1) {
          return {
            kind: "completed" as const,
            baseline: bindVerifiers(
              runBundle(completed.baseline, request.run_id),
              request.approved,
            ),
            candidate: bindVerifiers(
              runBundle(completed.candidate, request.run_id),
              request.approved,
            ),
          }
        }
        return {
          kind: "completed_repeats" as const,
          repeats: Array.from({ length: options.repeats }, (_, repeatIndex) => {
            const repeatRunId = calculateRepeatRunId({
              runId: request.run_id,
              stage: request.stage,
              stageInputDigest: request.stage_input_digest,
              repeatIndex,
            })
            const baseline = bindVerifiers(
              runBundle(completed.baseline, repeatRunId),
              request.approved,
            )
            const candidate = bindVerifiers(
              runBundle(completed.candidate, repeatRunId),
              request.approved,
            )
            return {
              repeat_index: repeatIndex,
              repeat_run_id: repeatRunId,
              baseline,
              candidate:
                repeatIndex === options.missingRepeat ? withFirstMissing(candidate) : candidate,
            }
          }),
        }
      },
      attestExecution: async (executionInput, request) => {
        const execution = parseStageExecution(executionInput)
        if (execution.kind === "completed") {
          return cycleFixture.ports.attestExecution(execution, request)
        }
        if (execution.kind !== "completed_repeats") throw new Error("expected repeats")
        const repeats = buildStageRepeatRegistry(execution.repeats)
        return sealStageExecutionAttestation({
          schema: "goppi.stage_execution_attestation.v2",
          run_id: request.run_id,
          stage: request.stage,
          stage_input_digest: request.stage_input_digest,
          project_config_digest: request.project_config_digest,
          case_ids: execution.repeats[0]?.baseline.outcomes.map((outcome) => outcome.case_id),
          expected_repeats: options.repeats,
          repeats,
          repeat_set_digest: calculateRepeatSetDigest(repeats),
        })
      },
    },
  )
  if (options.repeats === 2 && cycle.schema !== "goppi.manual_cycle_result.v2")
    throw new Error("expected v2 cycle")
  if (options.repeats === 1 && cycle.schema !== "goppi.manual_cycle_result.v1")
    throw new Error("expected v1 cycle")
  const { reservation } = await publishHistoricalLocalRunReservation(
    root,
    createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      alias: `repeat-view-${options.repeats}-${options.declared ? "declared" : "legacy"}-${
        options.missingRepeat ?? "complete"
      }-${options.stagePolicyMismatch ? "mismatch" : "matched"}`,
      plan_digest: plan.content_digest,
      execution_identity_digest: plan.content_digest,
      run_id: cycle.run_id,
      workspace_namespace: "a".repeat(64),
      baseline_snapshot_digest: plan.content_digest,
      candidate_snapshot_digest: plan.content_digest,
    }),
  )
  await publishHistoricalLocalRunResult(root, localResult(reservation, cycle), KEY)
  return { root, plan, result: await loadLocalRunResult(root, reservation.alias, KEY) }
}

function localResult(
  reservation: LocalRunReservation,
  cycle: Awaited<ReturnType<typeof runManualCycle>>,
) {
  const common = { reservation, profile: "synthetic_conformance" as const, observations: [] }
  return cycle.schema === "goppi.manual_cycle_result.v2"
    ? { schema: "goppi.local_run_result.v2" as const, cycle, ...common }
    : { schema: "goppi.local_run_result.v1" as const, cycle, ...common }
}

function bindVerifiers(
  bundle: ReturnType<typeof runBundle>,
  approved: ApprovedEvalsetBundle,
): ReturnType<typeof runBundle> {
  return reseal({
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => {
      const evalCase = approved.evalset.cases.find((item) => item.case_id === outcome.case_id)
      if (evalCase === undefined) throw new Error("missing repeated eval case")
      return {
        ...outcome,
        verifier: {
          verifier_id: evalCase.verifier.verifier_id,
          verifier_digest: evalCase.verifier.verifier_digest,
        },
      }
    }),
  })
}

function withFirstMissing(bundle: ReturnType<typeof runBundle>): ReturnType<typeof runBundle> {
  return reseal({
    ...bundle,
    outcomes: bundle.outcomes.map((outcome, index) =>
      index === 0
        ? { ...outcome, outcome: { kind: "unknown" as const, reason: "infra" } }
        : outcome,
    ),
  })
}

function reseal(bundle: ReturnType<typeof runBundle>): ReturnType<typeof runBundle> {
  const { content_digest: _digest, ...payload } = bundle
  return { ...payload, content_digest: calculateVerifierEvidenceDigest(payload) }
}
