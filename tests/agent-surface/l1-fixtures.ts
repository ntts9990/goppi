import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { initializeProject } from "../../src/application/init.js"
import type { ArmScheduleStageCases } from "../../src/application/live-execution/arm-schedule.js"
import { baselineFailureSource } from "../../src/application/live-execution/baseline-failure-source-binding.js"
import { initLocalExample } from "../../src/application/live-execution/example.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  createLocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../src/application/live-execution/native-plan.js"
import { calculateLocalNativeRequiredRuns } from "../../src/application/live-execution/native-preparation.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../src/application/live-execution/plan.js"
import { importLocalProposal } from "../../src/application/live-execution/proposal-import.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../src/application/live-execution/run-store.js"
import type { TaskWorldTaskResult } from "../../src/contracts/task-world-task-result.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../src/evalset/local-authoring.js"
import { developmentStageCaseIds } from "../../src/evalset/stage-partition.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"
import {
  sealDockerProcessReceipt,
  type TaskWorldDockerRequestV3,
  taskWorldBaseInventoryDigest,
  validateTaskWorldDockerRequestV3,
} from "../../src/runtime/docker-contracts.js"
import {
  createDockerAttemptStore,
  sealTaskWorldMountCheckpoint,
} from "../../src/runtime/docker-store.js"
import { recordFixtureGate } from "../application/live-execution/plan-version-fixtures.js"
import { COMPAT_SELECTION, exampleDeclaredModel } from "../support/provider-selection.js"
import { syntheticTaskResult } from "../task-world/task-result-fixture.js"

type Assignments = Parameters<typeof calculateLocalNativeRequiredRuns>[0]

/**
 * The L1 fixture of the agent surface: ten
 * task result states, the stored run, plan and project states, and the errors. Every state is
 * deterministic and needs no Docker, model or network.
 */
export const L1_TASK_STATES: readonly (readonly [string, TaskWorldTaskResult])[] = [
  ["not prepared", syntheticTaskResult("not_prepared", "not_applicable", "not_applicable")],
  ["policy prepared", syntheticTaskResult("policy_prepared", "not_applicable", "not_applicable")],
  [
    "attempt in progress",
    syntheticTaskResult("attempt_in_progress", "not_applicable", "not_applicable"),
  ],
  [
    "attempt recovery needed",
    syntheticTaskResult("attempt_recovery_needed", "not_applicable", "not_applicable"),
  ],
  ["patch not sealed", syntheticTaskResult("attempt_recorded", "not_sealed", "not_applicable")],
  [
    "patch not eligible",
    syntheticTaskResult("attempt_recorded", "not_eligible", "not_applicable", {
      reason_code: "scope_violation",
      delta: {
        status: "unattributed_workspace_delta",
        scope: "scope_violation",
        changed_paths: ["src/held.js", "src/state.js"],
        scope_violations: ["src/held.js"],
      },
    }),
  ],
  ["sealed, not run", syntheticTaskResult("attempt_recorded", "sealed", "not_run")],
  [
    "accepted locally",
    syntheticTaskResult("attempt_recorded", "sealed", "observed_accept_local_unverified", {
      reason_code: "verifier_accept",
    }),
  ],
  [
    "rejected",
    syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
      reason_code: "verifier_reject",
    }),
  ],
  [
    "evidence invalid",
    syntheticTaskResult("execution_evidence_invalid", "unknown", "unknown", {
      attempt_id: null,
      provider: null,
    }),
  ],
]

/** Candidate-chosen paths of a fixed shape: 27 characters each, sorted. */
export function changedPaths(count: number): string[] {
  return Array.from(
    { length: count },
    (_unused, index) =>
      `src/module-${String(Math.floor(index / 100)).padStart(3, "0")}/file-${String(index).padStart(4, "0")}.ts`,
  )
}

/** A task result whose attempt changed `count` paths inside the allowed scope. */
export function taskResultWithPaths(count: number): TaskWorldTaskResult {
  return syntheticTaskResult("attempt_recorded", "not_sealed", "not_applicable", {
    delta: {
      status: "unattributed_workspace_delta",
      scope: "within_allowed_paths",
      changed_paths: changedPaths(count),
      scope_violations: [],
    },
  })
}

export const UNFINISHED_RUN = "future-run"

/** A v3 reservation with its authenticated inventory presence: an unfinished, resumable run. */
export async function storeUnfinishedRun(root: string): Promise<string> {
  const digest = `sha256:${"a".repeat(64)}`
  const reserved = createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    for_self_improvement_gate: true,
    backend: "docker",
    alias: UNFINISHED_RUN,
    plan_digest: digest,
    execution_identity_digest: digest,
    run_id: digest,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: digest,
    candidate_snapshot_digest: digest,
    result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
  })
  const key = await loadLocalIntegrityKey(root, { create: true })
  await recordFixtureGate(root, "docker", digest)
  await reserveLocalRun(root, reserved, key, null)
  return reserved.plan_digest
}

/** An initialized example project with an approved evaluation set and an imported proposal. */
async function storeExampleSources(
  root: string,
  maxRuns: (assignments: Assignments) => number,
): Promise<
  Readonly<{
    paths: Awaited<ReturnType<typeof initLocalExample>>["paths"]
    bindings: Readonly<{
      approvedDraftDigest: string
      proposalDigest: string
      stageCases: ArmScheduleStageCases
    }>
  }>
> {
  const paths = (await initLocalExample(root, { scenario: "better" })).paths
  const evalsetSpec = JSON.parse(await readFile(join(root, paths.evalset_authoring), "utf8"))
  const authored = await authorLocalEvalset(root, evalsetSpec, {
    hasEarlierDraft: async () => false,
  })
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "agent-surface-reviewer",
    decided_at: "2026-11-16T00:00:00.000Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: evalsetSpec.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
  })
  const proposalSpec = JSON.parse(await readFile(join(root, paths.proposal_import), "utf8"))
  const proposal = await importLocalProposal(
    root,
    {
      ...proposalSpec,
      rollout_budget: {
        ...proposalSpec.rollout_budget,
        max_runs: maxRuns(approved.partition.assignments),
      },
    },
    baselineFailureSource,
  )
  if (proposal.kind !== "proposal") throw new Error("fixture proposal declined")
  return {
    paths,
    bindings: {
      approvedDraftDigest: authored.draft.content_digest,
      proposalDigest: proposal.artifact.content_digest,
      stageCases: developmentStageCaseIds(approved.partition),
    },
  }
}

/** An example project with one sealed Docker plan. */
export async function storeValidPlan(root: string): Promise<string> {
  const { paths, bindings } = await storeExampleSources(
    root,
    (assignments) => assignments.length * 2,
  )
  const authoring = JSON.parse(await readFile(join(root, paths.docker_plan_authoring), "utf8"))
  const plan = createLocalDockerCyclePlan(authoring, { ...bindings, forSelfImprovementGate: true })
  await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
  return plan.content_digest
}

/**
 * An example project whose native plans run Pi. Each call of the returned function stores one plan
 * with the given changes to a runner that names the Pi identity `identity`.
 */
export async function storeNativePiPlans(
  root: string,
  identity: string,
): Promise<(planId: string, runner?: Readonly<Record<string, unknown>>) => Promise<string>> {
  const { paths, bindings } = await storeExampleSources(root, (assignments) =>
    calculateLocalNativeRequiredRuns(assignments, 1),
  )
  await enrollProjectDataIdentity(root)
  await initializeProject(root, "./harness")
  const authoring = JSON.parse(await readFile(join(root, paths.native_plan_authoring), "utf8"))
  return async (planId, runner = {}) => {
    const plan = createLocalNativeCyclePlan(
      {
        ...authoring,
        plan_id: planId,
        runner: {
          profile: "pi_1_8_0",
          executable: authoring.runner.executable,
          profile_identity_digest: identity,
          provider: COMPAT_SELECTION.provider,
          endpoint: COMPAT_SELECTION.endpoint,
          model: COMPAT_SELECTION.model,
          declared_model: exampleDeclaredModel(),
          ordinary_environment_names: [],
          credential_environment_names: [COMPAT_SELECTION.credentialEnvName],
          pi_resources: { extension_entrypoints: ["harness/tools/task-runner.mjs"] },
          ...runner,
        },
      },
      { ...bindings, forSelfImprovementGate: true },
    )
    await storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: true })
    return plan.content_digest
  }
}

export const WORLD_ATTEMPT = "probe-one"

/** A retained model-free Docker attempt that exited `exitCode`, cleaned up, without Docker. */
export async function storeWorldAttempt(
  root: string,
  exitCode: number,
  attemptId: string = WORLD_ATTEMPT,
): Promise<void> {
  const request = worldRequest(attemptId)
  const containerName = attemptId === WORLD_ATTEMPT ? "goppi-world-l1" : `goppi-world-${attemptId}`
  const validated = validateTaskWorldDockerRequestV3(request)
  if (!validated.ok) throw new Error("fixture request invalid")
  const store = await createDockerAttemptStore(root)
  const image = `sha256:${"b".repeat(64)}`
  await store.reserveTaskWorld({
    attempt_id: request.attempt_id,
    request_digest: validated.requestDigest,
    image_repo_digest: request.image_repo_digest,
    image_id: image,
    platform: "linux",
    architecture: "amd64",
    container_name: containerName,
    project_scope_id: store.projectScopeId,
    request,
  })
  const containerId = "c".repeat(64)
  await store.persistContainer(request.attempt_id, {
    schema: "goppi.docker_container_created.v1",
    container_id: containerId,
    container_name: containerName,
    image_id: image,
  })
  await store.persistMountCheck(
    request.attempt_id,
    sealTaskWorldMountCheckpoint({
      schema: "goppi.task_world_mount_checked.v1",
      container_id: containerId,
      source: request.workspace.canonical_path,
      target: "/work",
      rw: true,
      git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
      user: "501:20",
      network: "none",
      readonly_rootfs: true,
      memory_bytes: request.limits.memory_bytes,
      nano_cpus: 1_000_000_000,
      pids: request.limits.pids,
    }),
  )
  await store.persistStartIntent(request.attempt_id)
  const receipt = sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: validated.requestDigest,
    image_repo_digest: request.image_repo_digest,
    image_id: image,
    platform: "linux",
    architecture: "amd64",
    container_id: containerId,
    termination_reason: "completed",
    exit_code: exitCode,
    oom_killed: false,
    output_available: true,
    stdout_digest: `sha256:${"d".repeat(64)}`,
    stderr_digest: `sha256:${"e".repeat(64)}`,
    observed_started_at: "2026-11-12T00:00:00.000Z",
    observed_finished_at: "2026-11-12T00:00:01.000Z",
    duration_ms: 1_000,
  })
  await store.persistTerminalObserved(request.attempt_id, receipt)
  await store.persistReceipt(request.attempt_id, receipt)
  await store.persistCleanup(request.attempt_id, containerId)
}

function worldRequest(attemptId: string): TaskWorldDockerRequestV3 {
  return {
    schema: "goppi.docker_process_request.v3",
    operation: "task_world_fixture",
    attempt_id: attemptId,
    image_repo_digest: `node@sha256:${"a".repeat(64)}`,
    executable: "/usr/local/bin/node",
    argv: ["--version"],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 1_000,
      docker_cli_timeout_ms: 1_000,
      output_bytes: 1_024,
      memory_bytes: 128 * 1_024 * 1_024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16 * 1_024 * 1_024,
    },
    profile: "deterministic_two_file.v1",
    user: { uid: 501, gid: 20 },
    workspace: {
      source_kind: "candidate_workspace",
      source_provenance: "caller_supplied_unverified",
      source_leaf_relative: `${attemptId}/workspace`,
      canonical_path: `/workspaces/${attemptId}/workspace`,
      identity: { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16832 },
      materialize_receipt_digest: `sha256:${"2".repeat(64)}`,
      agent_draft_digest: `sha256:${"3".repeat(64)}`,
      base_tree_oid: "4".repeat(40),
      exposure_digest: `sha256:${"5".repeat(64)}`,
      base_inventory_digest: taskWorldBaseInventoryDigest([]),
      base_files: [],
      target: "/work",
      mode: "readwrite",
    },
  }
}
