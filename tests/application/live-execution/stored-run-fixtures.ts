import { lstat, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  calculateRunId,
  parseCycleRequest,
  parseStageExecution,
} from "../../../src/application/cycle/boundaries.js"
import { runManualCycle } from "../../../src/application/cycle/service.js"
import { FIXED_PROGRAM_VERSION } from "../../../src/application/live-execution/fixed-program-version.js"
import {
  createLocalNativeCyclePlan,
  type LocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../../src/application/live-execution/native-plan.js"
import {
  createLocalDockerCyclePlan,
  type LocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import {
  createLocalRunReservation,
  type LocalRunReservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import type { VerifierEvidenceBundle } from "../../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../../src/binding/verifier-evidence-digest.js"
import type { HardFailure } from "../../../src/contracts/common.js"
import { sealPatchManifestV2 } from "../../../src/contracts/patch-manifest-v2.js"
import type { DevelopmentStage } from "../../../src/contracts/stage.js"
import { calculateEvalsetApprovalReceiptDigest } from "../../../src/evalset/authoring.js"
import { createAuthoringView, partitionEvalset } from "../../../src/evalset/split.js"
import { developmentStageCaseIds } from "../../../src/evalset/stage-partition.js"
import { type ApprovedEvalsetBundle, loadApprovedEvalset } from "../../../src/evalset/storage.js"
import { type Evalset, EvalsetSchema } from "../../../src/evalset/types.js"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"
import {
  sealStageExecutionAttestation,
  sealStageStopReceipt,
} from "../../../src/measurement/receipts.js"
import {
  buildStageRepeatRegistry,
  calculateRepeatRunId,
  calculateRepeatSetDigest,
} from "../../../src/measurement/repeat-evidence.js"
import {
  type ProjectConfig,
  ProjectConfigSchema,
  sealProjectConfig,
} from "../../../src/project/contracts.js"
import {
  writeImmutableProjectJson,
  writeImmutableProjectText,
} from "../../../src/project/immutable-artifacts.js"
import { type ProposalArtifact, sealProposalArtifact } from "../../../src/proposals/contracts.js"
import { createPatchManifestV2Payload, DIGEST_A } from "../../contracts/fixtures.js"
import { createEvalset } from "../../evalset/fixtures.js"
import { completedStage, createFixture } from "../cycle-fixtures.js"
import { configBundle, runBundle } from "../cycle-verifier-fixtures.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
} from "./historical-run-artifacts.js"

export const FIXTURE_KEY = new Uint8Array(32).fill(7)
const IMAGE = `node@sha256:${"a".repeat(64)}`

export type FixturePlanSchema = "v5" | "v5-receipt"
export type RemovedFixturePlanSchema = "v1" | "v2" | "v3" | "v4"
export type FixtureCycle = Awaited<ReturnType<typeof runManualCycle>>

/** Authoring input for removed Docker plan schemas (`v1`–`v4`), used only to verify `VERSION_NOT_READ`. */
export function removedFixtureAuthoring(planSchema: RemovedFixturePlanSchema, repeats: number) {
  const base = fixtureAuthoring("v5", repeats)
  const v1Policy = {
    schema: "goppi.measurement_policy.v1" as const,
    profile: "stable" as const,
    expected_repeats: repeats,
    stable_claims: base.measurement_policy.stable_claims,
    primary_inference_repeat_index: 0 as const,
    confirmation: { mode: "disabled" as const },
    fixed_horizon: { alpha: 0.05, non_inferiority_margin: 0.1, minimum_pairs: 1 },
    completeness: { maximum_case_drop_rate: 0 },
    aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
  }
  return {
    ...base,
    schema: `goppi.local_docker_cycle_plan_authoring.${planSchema}` as const,
    plan_id: `fixture-${planSchema}-${repeats}`,
    ...(planSchema === "v4" ? { holdout_exposure: { mode: "local_receipt_v1" as const } } : {}),
    measurement_policy:
      planSchema === "v1" || planSchema === "v2" ? v1Policy : base.measurement_policy,
  }
}

/** Deterministic authoring input; only root-independent values reach sealed digests. */
export function fixtureAuthoring(planSchema: FixturePlanSchema, repeats: number) {
  const fixture = createFixture(join(tmpdir(), "goppi-stored-run-authoring"))
  const { content_digest: _digest, ...gate } = fixture.ports.context.gatePolicy
  const policy = {
    ...fixture.ports.context.measurementPolicy,
    expected_repeats: repeats,
    fixed_horizon: {
      alpha: 0.05,
      minimum_meaningful_improvement: 0.05,
      non_inferiority_margin: 0.1,
      minimum_pairs: 1,
    },
  }
  return {
    schema: "goppi.local_docker_cycle_plan_authoring.v5" as const,
    plan_id: `fixture-${planSchema}-${repeats}`,
    approved_draft: "approved-cases",
    proposal: "candidate-edit",
    runner: {
      profile: "deterministic_node_conformance" as const,
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node" as const,
      network: "none" as const,
      credential_environment_names: [] as const,
    },
    verifier: {
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", "process.exit(0)"],
      protocol: "json_stdio_v2" as const,
      network: "none" as const,
    },
    resources: {
      workload_timeout_ms: 10_000,
      docker_cli_timeout_ms: 5_000,
      output_bytes: 65_536,
      memory_bytes: 134_217_728,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16_777_216,
      work_tmpfs_bytes: 16_777_216,
    },
    repeats,
    gate_policy: gate,
    ...(planSchema === "v5-receipt"
      ? { holdout_exposure: { mode: "local_receipt_v1" as const } }
      : {}),
    measurement_policy: policy,
  }
}

export function defaultFixtureStageCases(evalset: Evalset = EvalsetSchema.parse(createEvalset())) {
  return developmentStageCaseIds(partitionEvalset(evalset).receipt)
}

/**
 * Seals a plan and runs a fixture cycle without Docker, leaving the project a real run leaves
 * behind: the sealed config, the stored proposal and approved evalset the plan binds to, every
 * verifier evidence bundle and every measurement receipt. A stored result is then re-verified
 * against that material on load, as a real one is.
 */
export async function runFixtureCycle(
  root: string,
  authoring: unknown,
  options: Readonly<{
    pauseAfterStage?: DevelopmentStage
    /** The evalset that the run measures. The default one has 4 explore and 2 confirm cases. */
    evalset?: ReturnType<typeof createEvalset>
    /** Closes a stage before its evaluation: for hard failures when given, else as partial. */
    stop?: Readonly<{
      stage: DevelopmentStage
      limitation: string
      hardFailures?: readonly HardFailure[]
    }>
    /** Rewrites an arm's outcomes before the bundle is bound, sealed and stored. */
    arm?: (
      variant: "baseline" | "candidate",
      bundle: ReturnType<typeof runBundle>,
      repeatIndex?: number,
    ) => ReturnType<typeof runBundle>
  }> = {},
): Promise<Readonly<{ plan: LocalDockerCyclePlan; cycle: FixtureCycle }>> {
  const cycleFixture = createFixture(root, options.evalset)
  if (options.evalset !== undefined)
    await writeApprovedEvalset(root, EvalsetSchema.parse(options.evalset))
  const project = await writeStoredRunProject(root)
  const plan = await storeFixturePlan(root, authoring)
  const configDigest = project.config.content_digest
  const bound = async (
    variant: "baseline" | "candidate",
    bundle: ReturnType<typeof runBundle>,
    approved: ApprovedEvalsetBundle,
    repeatIndex = 0,
  ) => {
    const armed = options.arm === undefined ? bundle : options.arm(variant, bundle, repeatIndex)
    const written = bindVerifiers(configBundle(armed, configDigest), approved)
    await writeVerifierBundle(root, written)
    return written
  }
  const cycle = await runManualCycle(
    {
      ...cycleFixture.input,
      ...(options.pauseAfterStage === undefined
        ? {}
        : { pause_after_stage: options.pauseAfterStage }),
    },
    {
      ...cycleFixture.ports,
      context: {
        ...cycleFixture.ports.context,
        measurementPolicy: MeasurementPolicyV2Schema.parse(plan.measurement_policy),
        gatePolicy: plan.gate_policy,
        projectConfigDigest: configDigest,
      },
      executeStage: async (request) => {
        if (options.stop?.stage === request.stage) {
          return {
            kind: "stopped" as const,
            receipt: sealStageStopReceipt({
              schema: "goppi.stage_stop_receipt.v1",
              run_id: request.run_id,
              stage: request.stage,
              stage_input_digest: request.stage_input_digest,
              reason: options.stop.hardFailures === undefined ? "partial" : "hard_failure",
              hard_failures: [...(options.stop.hardFailures ?? [])],
              limitations: [options.stop.limitation],
            }),
          }
        }
        const completed = completedStage(request.stage, request.run_id, options.evalset)
        if (plan.repeats === 1) {
          return {
            kind: "completed" as const,
            baseline: await bound(
              "baseline",
              runBundle(completed.baseline, request.run_id),
              request.approved,
            ),
            candidate: await bound(
              "candidate",
              runBundle(completed.candidate, request.run_id),
              request.approved,
            ),
          }
        }
        const repeats = []
        for (let repeatIndex = 0; repeatIndex < plan.repeats; repeatIndex += 1) {
          const repeatRunId = calculateRepeatRunId({
            runId: request.run_id,
            stage: request.stage,
            stageInputDigest: request.stage_input_digest,
            repeatIndex,
          })
          repeats.push({
            repeat_index: repeatIndex,
            repeat_run_id: repeatRunId,
            baseline: await bound(
              "baseline",
              runBundle(completed.baseline, repeatRunId),
              request.approved,
              repeatIndex,
            ),
            candidate: await bound(
              "candidate",
              runBundle(completed.candidate, repeatRunId),
              request.approved,
              repeatIndex,
            ),
          })
        }
        return { kind: "completed_repeats" as const, repeats }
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
          expected_repeats: plan.repeats,
          repeats,
          repeat_set_digest: calculateRepeatSetDigest(repeats),
        })
      },
    },
  )
  await writeMeasurementReceipts(root, cycle)
  return { plan, cycle }
}

/**
 * The run ID runFixtureCycle will compute for this plan, so a test can reserve the run first as a
 * current goppi does: the reservation creates the run directory the cycle then writes under.
 */
export async function fixtureRunId(
  root: string,
  plan: LocalDockerCyclePlan,
  options: Readonly<{ pauseAfterStage?: DevelopmentStage }> = {},
): Promise<string> {
  const cycleFixture = createFixture(root)
  const project = await writeStoredRunProject(root)
  const loadApproved = cycleFixture.ports.loadApproved
  if (loadApproved === undefined) throw new Error("the cycle fixture loads its approval")
  return calculateRunId({
    request: parseCycleRequest({
      ...cycleFixture.input,
      ...(options.pauseAfterStage === undefined
        ? {}
        : { pause_after_stage: options.pauseAfterStage }),
    }),
    approval: (await loadApproved()).receipt,
    projectConfigDigest: project.config.content_digest,
    gatePolicy: plan.gate_policy,
    measurementPolicy: MeasurementPolicyV2Schema.parse(plan.measurement_policy),
  })
}

/**
 * Seals and stores a native plan with the same approval, proposal and policies as the Docker
 * plan `authoring` seals, so a fixture cycle run under that plan also matches this one. A native
 * reservation resolves its plan among the native plans.
 */
export async function storeFixtureNativePlan(
  root: string,
  authoring: ReturnType<typeof fixtureAuthoring>,
): Promise<LocalNativeCyclePlan> {
  const project = await writeStoredRunProject(root)
  const approvedDraftDigest = createFixture(root).input.approved_draft_digest
  const approved = await loadApprovedEvalset(join(root, "goppi.project.json"), approvedDraftDigest)
  const executable = { path: process.execPath, content_digest: DIGEST_A }
  return storeLocalNativeCyclePlan(
    root,
    createLocalNativeCyclePlan(
      {
        schema: "goppi.local_native_cycle_plan_authoring.v2",
        backend: "native",
        plan_id: `${authoring.plan_id}-native`,
        approved_draft: authoring.approved_draft,
        proposal: authoring.proposal,
        runner: {
          profile: "deterministic_node_conformance",
          executable,
          profile_identity_digest: DIGEST_A,
          ordinary_environment_names: [],
          credential_environment_names: [],
        },
        verifier: {
          executable,
          profile_identity_digest: DIGEST_A,
          argv: ["-e", "process.exit(0)"],
          protocol: "json_stdio_v2",
        },
        resources: {
          workload_timeout_ms: 10_000,
          termination_grace_ms: 100,
          stdout_bytes: 65_536,
          stderr_bytes: 65_536,
        },
        repeats: authoring.repeats,
        measurement_policy: authoring.measurement_policy,
        gate_policy: authoring.gate_policy,
      },
      {
        forSelfImprovementGate: true,
        approvedDraftDigest,
        proposalDigest: project.proposal.content_digest,
        stageCases: developmentStageCaseIds(approved.partition),
      },
    ),
    { forSelfImprovementGate: true },
  )
}

/** Seals and stores a plan bound to the fixture approval and proposal, without running it. */
export async function storeFixturePlan(
  root: string,
  authoring: unknown,
): Promise<LocalDockerCyclePlan> {
  const project = await writeStoredRunProject(root)
  const approvedDraftDigest = createFixture(root).input.approved_draft_digest
  const approved = await loadApprovedEvalset(join(root, "goppi.project.json"), approvedDraftDigest)
  return storeLocalDockerCyclePlan(
    root,
    createLocalDockerCyclePlan(authoring, {
      forSelfImprovementGate: true,
      approvedDraftDigest,
      proposalDigest: project.proposal.content_digest,
      stageCases: developmentStageCaseIds(approved.partition),
    }),
    { forSelfImprovementGate: true },
  )
}

export type StoredRunProject = Readonly<{ config: ProjectConfig; proposal: ProposalArtifact }>

/**
 * Writes the material a stored run is re-verified against, each piece once per project: the
 * sealed project config (an existing one, such as `goppi init` writes, is kept and used), the
 * stored proposal whose manifest is the fixture patch, and the approved evalset under the draft
 * digest the fixture cycle names.
 */
export async function writeStoredRunProject(root: string): Promise<StoredRunProject> {
  const fixture = storedRunProject()
  const configPath = join(root, ".goppi/config.json")
  let config = fixture.config
  if (await exists(configPath))
    config = ProjectConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")))
  else await writeImmutableProjectJson(root, ".goppi/config.json", config)
  const proposalName = fixture.proposal.content_digest.slice("sha256:".length)
  if (!(await exists(join(root, `.goppi/proposals/${proposalName}.json`)))) {
    await writeImmutableProjectJson(root, `.goppi/proposals/${proposalName}.json`, fixture.proposal)
    await writeImmutableProjectText(
      root,
      `.goppi/proposals/${proposalName}.diff`,
      fixture.proposal.unified_diff,
    )
  }
  if (!(await exists(join(root, `.goppi/evalset/approved/${DIGEST_A.slice("sha256:".length)}`))))
    await writeApprovedEvalset(root)
  return { config, proposal: fixture.proposal }
}

/**
 * Writes an approved evalset under the draft digest every fixture plan names. By default it
 * is the one the cycle fixture evaluates, so the cycle, the replay and the export read the
 * same evalset and partition; a test passes another to store one the run never measured.
 */
export async function writeApprovedEvalset(
  root: string,
  evalset: Evalset = EvalsetSchema.parse(createEvalset()),
): Promise<void> {
  const partition = partitionEvalset(evalset).receipt
  const approvalPayload = {
    schema: "goppi.evalset_approval_receipt.v1" as const,
    draft_digest: DIGEST_A,
    evalset_digest: evalset.content_digest,
    decision: "approved" as const,
    reviewer_id: "human-reviewer",
    leakage_checklist: {
      no_solution_diffs: true as const,
      no_hidden_verifier_in_authoring: true as const,
      split_fixed_before_candidate_results: true as const,
      private_confirm_separated: true as const,
    },
    case_ids: evalset.cases.map((evalCase) => evalCase.case_id),
    decided_at: "2026-08-27T00:00:00.000Z",
    assignment_digest: partition.assignment_digest,
  }
  const approved = `.goppi/evalset/approved/${DIGEST_A.slice("sha256:".length)}`
  await writeImmutableProjectJson(root, `${approved}/evalset.json`, evalset)
  await writeImmutableProjectJson(root, `${approved}/approval-receipt.json`, {
    ...approvalPayload,
    content_digest: calculateEvalsetApprovalReceiptDigest(approvalPayload),
  })
  await writeImmutableProjectJson(root, `${approved}/partition-receipt.json`, partition)
  await writeImmutableProjectJson(root, `${approved}/authoring.json`, createAuthoringView(evalset))
}

/** The project-relative path where a verifier evidence bundle is stored. */
export function evidencePathFor(digest: string): string {
  return `.goppi/evidence/verifier/${digest.slice("sha256:".length)}.json`
}

/** Stores one verifier evidence bundle where the replay reads it. */
export async function writeVerifierBundle(
  root: string,
  bundle: VerifierEvidenceBundle,
): Promise<void> {
  await writeImmutableProjectJson(root, evidencePathFor(bundle.content_digest), bundle)
}

/**
 * Stores each evaluated stage's measurement receipt. The replay reads it back and compares it byte
 * for byte with the one the cycle sealed.
 */
export async function writeMeasurementReceipts(root: string, cycle: FixtureCycle): Promise<void> {
  for (const artifact of cycle.stage_artifacts) {
    if (artifact.status !== "evaluated") continue
    await writeImmutableProjectJson(
      root,
      `.goppi/evidence/measurements/${artifact.measurement_receipt.content_digest.slice("sha256:".length)}.json`,
      artifact.measurement_receipt,
    )
  }
}

function storedRunProject(): StoredRunProject {
  const config = sealProjectConfig({
    schema: "goppi.project_config.v1",
    project_id: "stored-run-fixture",
    target_root: "target",
    environment_allowlist: [],
    runner: { schema: "goppi.runner_command.v1", executable: "runner", argv: [] },
    verifier: {
      schema: "goppi.verifier_command.v1",
      executable: "verifier",
      argv: [],
      protocol: "json_stdio_v1",
    },
    budgets: {
      case: { max_rollouts: 1, max_tokens: 1, max_cost_usd: 1, timeout_ms: 1 },
      stage: { max_rollouts: 1, max_tokens: 1, max_cost_usd: 1, timeout_ms: 1 },
      run: { max_rollouts: 1, max_tokens: 1, max_cost_usd: 1, timeout_ms: 1 },
    },
    proposal_provider: {
      schema: "goppi.proposal_provider.v1",
      kind: "deterministic",
      enabled: true,
    },
  })
  const manifest = sealPatchManifestV2(createPatchManifestV2Payload())
  const change = manifest.changes[0]
  if (change?.before_digest === undefined || change.after_digest === undefined) {
    throw new Error("fixture patch manifest must carry one modify change")
  }
  const proposal = sealProposalArtifact({
    schema: "goppi.review_proposal.v1",
    proposal_id: manifest.patch_id,
    manifest,
    provider: {
      identity: {
        kind: "deterministic",
        template_id: "goppi.deterministic_proposal.v1",
        config_digest: DIGEST_A,
      },
      output_digest: DIGEST_A,
    },
    unified_diff: `--- a/${change.path}\n+++ b/${change.path}\n@@ -1 +1 @@\n-old\n+new\n`,
    target: {
      component: change.component,
      path: change.path,
      evolve_block_id: "verification",
      before_digest: change.before_digest,
      after_digest: change.after_digest,
    },
    authority: { human_review: "required", apply_authorized: false, merge_authorized: false },
  })
  return { config, proposal }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

export async function reserveFixtureRun(
  root: string,
  plan: LocalDockerCyclePlan,
  cycle: FixtureCycle,
  alias: string,
): Promise<LocalRunReservation> {
  return (
    await publishHistoricalLocalRunReservation(
      root,
      createHistoricalLocalRunReservation({
        schema: "goppi.local_run_reservation.v1",
        alias,
        plan_digest: plan.content_digest,
        execution_identity_digest: plan.content_digest,
        run_id: cycle.run_id,
        workspace_namespace: "a".repeat(64),
        baseline_snapshot_digest: plan.content_digest,
        candidate_snapshot_digest: plan.content_digest,
      }),
    )
  ).reservation
}

/**
 * Reserves a run the way a current goppi does, before its cycle runs: a v3 reservation with its
 * result contract and an inventory-presence marker that records the current fixed-program
 * version, so loading the result needs no search of historical evidence. `runId` is the run the
 * cycle will compute from its inputs (calculateRunId).
 */
export async function reserveCurrentFixtureRun(
  root: string,
  plan: LocalDockerCyclePlan,
  runId: string,
  alias: string,
  key: Uint8Array,
  holdoutExposure: "required" | "prohibited" = "prohibited",
): Promise<LocalRunReservation> {
  return (
    await reserveLocalRun(
      root,
      createLocalRunReservation({
        schema: "goppi.local_run_reservation.v3",
        backend: "docker",
        alias,
        plan_digest: plan.content_digest,
        execution_identity_digest: plan.content_digest,
        run_id: runId,
        workspace_namespace: "a".repeat(64),
        baseline_snapshot_digest: plan.content_digest,
        candidate_snapshot_digest: plan.content_digest,
        result_contract: {
          schema: "goppi.local_run_result.v4",
          holdout_exposure: holdoutExposure,
        },
      }),
      key,
      FIXED_PROGRAM_VERSION,
    )
  ).reservation
}

function bindVerifiers(
  bundle: ReturnType<typeof runBundle>,
  approved: ApprovedEvalsetBundle,
): ReturnType<typeof runBundle> {
  const { content_digest: _digest, ...payload } = {
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => {
      const evalCase = approved.evalset.cases.find((item) => item.case_id === outcome.case_id)
      if (evalCase === undefined) throw new Error("missing fixture eval case")
      return {
        ...outcome,
        verifier: {
          verifier_id: evalCase.verifier.verifier_id,
          verifier_digest: evalCase.verifier.verifier_digest,
        },
      }
    }),
  }
  return { ...payload, content_digest: calculateVerifierEvidenceDigest(payload) }
}
