import {
  createLocalAaPairPlan,
  deriveLocalAaAttemptId,
  deriveLocalAaExpectedPublicIdentityDigest,
  type LocalAaPairEnrollmentV1,
  type LocalAaPairPlanAuthoringV1,
  type LocalAaParsedOutcomeV1,
  type LocalAaProcessObservationV1,
  sealLocalAaPairEnrollment,
  sealLocalAaParsedOutcome,
  sealLocalAaProcessObservation,
} from "../../../src/application/local-aa/contracts.js"
import {
  calculateLocalAaHarnessManifest,
  deriveLocalAaRunId,
  deriveLocalAaWorkspaceNamespace,
} from "../../../src/application/local-aa/identity-contracts.js"
import {
  calculateEvalsetApprovalReceiptDigest,
  type EvalsetApprovalReceipt,
} from "../../../src/evalset/authoring.js"
import { createAuthoringView, partitionEvalset } from "../../../src/evalset/split.js"
import type { MeasurementPolicyV2 } from "../../../src/measurement/policy.js"
import { sealProjectConfig } from "../../../src/project/contracts.js"
import { calculateHarnessManifestDigest } from "../../../src/proposals/digests.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import { calculateVerifierRuntimeDigest } from "../../../src/verifier/docker-protocol.js"
import { createEvalset } from "../../evalset/fixtures.js"
import { LOCAL_AA_GOLDEN_KEY } from "./golden-vectors.js"

export const AA_DIGEST_A = `sha256:${"a".repeat(64)}`
export const AA_DIGEST_B = `sha256:${"b".repeat(64)}`
export const AA_IMAGE = `node@sha256:${"c".repeat(64)}`

export function createLocalAaPolicy(
  replacement: Partial<MeasurementPolicyV2["fixed_horizon"]> = {},
): MeasurementPolicyV2 {
  return {
    schema: "goppi.measurement_policy.v2",
    profile: "stable",
    expected_repeats: 1,
    stable_claims: [
      "catastrophe_absence",
      "target_improvement",
      "non_regression",
      "confirmation_readiness",
      "evaluation_reliability",
      "data_completeness",
      "selection_validity",
    ],
    primary_metric: {
      kind: "paired_binary_task_success_rate",
      success_source: "independent_verifier",
      analysis_unit: "case",
      contrast: "candidate_minus_baseline",
    },
    fixed_horizon: {
      alpha: 0.05,
      minimum_meaningful_improvement: 0.05,
      non_inferiority_margin: 0.1,
      minimum_pairs: 1,
      ...replacement,
    },
    completeness: { maximum_case_drop_rate: 0 },
    primary_inference_repeat_index: 0,
    confirmation: { mode: "disabled" },
    aa: { alpha: 0.05, minimum_splits: 10, minimum_agreement: 0.9 },
  }
}

export function createLocalAaAuthoring(
  armOrder: readonly ["baseline", "candidate"] | readonly ["candidate", "baseline"] = [
    "baseline",
    "candidate",
  ],
): LocalAaPairPlanAuthoringV1 {
  return {
    schema: "goppi.local_aa_pair_plan_authoring.v1",
    plan_id: "aa-contract",
    approved_draft: "approved-fixture",
    profile: "conformance_only",
    runner: {
      profile: "deterministic_node_conformance",
      image_repo_digest: AA_IMAGE,
      executable: "/usr/local/bin/node",
      network: "none",
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier: {
      image_repo_digest: AA_IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", "process.exit(0)"],
      protocol: "json_stdio_v2",
      network: "none",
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
    repeats: 1,
    arm_order: armOrder,
    rollout_budget: { max_runner_attempts: 12, max_cost_usd: 0 },
    measurement_policy: createLocalAaPolicy(),
  }
}

export function createFrozenLocalAaEnrollment(): Readonly<{
  plan: ReturnType<typeof createLocalAaPairPlan>
  enrollment: LocalAaPairEnrollmentV1
}> {
  const plan = createLocalAaPairPlan({
    forSelfImprovementGate: true,
    authoring: createLocalAaAuthoring(),
    approvedDraftDigest: AA_DIGEST_A,
    integrityKey: LOCAL_AA_GOLDEN_KEY,
  })
  const evalset = createEvalset()
  const partition = partitionEvalset(evalset).receipt
  const authoring = createAuthoringView(evalset)
  const receiptPayload = {
    schema: "goppi.evalset_approval_receipt.v1" as const,
    draft_digest: AA_DIGEST_A,
    evalset_digest: evalset.content_digest,
    decision: "approved" as const,
    reviewer_id: "fixture-reviewer",
    leakage_checklist: {
      no_solution_diffs: true as const,
      no_hidden_verifier_in_authoring: true as const,
      split_fixed_before_candidate_results: true as const,
      private_confirm_separated: true as const,
    },
    case_ids: evalset.cases.map((entry) => entry.case_id),
    decided_at: "2026-09-13T00:00:00.000Z",
    assignment_digest: partition.assignment_digest,
  }
  const receipt: EvalsetApprovalReceipt = {
    ...receiptPayload,
    content_digest: calculateEvalsetApprovalReceiptDigest(receiptPayload),
  }
  const config = sealProjectConfig({
    schema: "goppi.project_config.v1",
    project_id: "local-aa",
    target_root: "target",
    environment_allowlist: ["CI"],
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
  const workspace = deriveLocalAaWorkspaceNamespace(plan.content_digest, plan.plan_id)
  const snapshotDigest = AA_DIGEST_B
  const harnessFiles: readonly { path: string; digest: string; bytes: number }[] = []
  const manifest = calculateLocalAaHarnessManifest(harnessFiles)
  const runId = deriveLocalAaRunId({
    alias: plan.plan_id,
    planDigest: plan.content_digest,
    approvalReceiptDigest: receipt.content_digest,
    evalsetDigest: evalset.content_digest,
    assignmentDigest: partition.assignment_digest,
    configDigest: config.content_digest,
    snapshotSourceDigest: snapshotDigest,
    orderedCaseIds: partition.explore_case_ids,
    armOrder: plan.arm_order,
  })
  const enrollment = sealLocalAaPairEnrollment(
    {
      schema: "goppi.local_aa_pair_enrollment.v1",
      alias: plan.plan_id,
      plan_digest: plan.content_digest,
      aa_run_id: runId,
      workspace_namespace: workspace,
      approved: {
        draft_digest: AA_DIGEST_A,
        evalset,
        approval_receipt: receipt,
        partition_receipt: partition,
        authoring_view: authoring,
      },
      logical_stage: "held_in",
      private_partition: "explore",
      ordered_case_ids: partition.explore_case_ids,
      project_config: config,
      harness: {
        harness_version: calculateHarnessManifestDigest(manifest),
        manifest,
        snapshot_bind: {
          source_leaf_relative: `.goppi/workspaces/${workspace}/baseline`,
          source_digest: snapshotDigest,
          target: "/goppi/harness",
          mode: "readonly",
        },
        files: harnessFiles,
      },
      arm_order: plan.arm_order,
      target_criterion: {
        measurement_policy_digest: plan.measurement_policy_digest,
        method: "tango_score_interval_v1",
        estimand: "candidate_minus_baseline_binary_success_rate",
        two_sided_alpha: 2 * plan.measurement_policy.fixed_horizon.alpha,
        minimum_meaningful_improvement:
          plan.measurement_policy.fixed_horizon.minimum_meaningful_improvement,
        minimum_pairs: plan.measurement_policy.fixed_horizon.minimum_pairs,
        decision_rule: "low_strictly_greater_than_minimum_meaningful_improvement",
      },
    },
    LOCAL_AA_GOLDEN_KEY,
  )
  return { plan, enrollment }
}

export function createCompletedLocalAaFacts(
  enrollment: LocalAaPairEnrollmentV1,
  values: Readonly<Record<"baseline" | "candidate", readonly boolean[]>>,
  options: Readonly<{ exactExpectedIdentity?: boolean }> = {},
): Readonly<{
  processObservations: readonly LocalAaProcessObservationV1[]
  parsedOutcomes: readonly LocalAaParsedOutcomeV1[]
}> {
  const processObservations: LocalAaProcessObservationV1[] = []
  const parsedOutcomes: LocalAaParsedOutcomeV1[] = []
  let containerOrdinal = 1
  const verifierPlan = createLocalAaAuthoring().verifier
  for (const [armPosition, arm] of enrollment.arm_order.entries()) {
    for (const [caseIndex, caseId] of enrollment.ordered_case_ids.entries()) {
      const evalCase = enrollment.approved.evalset.cases.find((entry) => entry.case_id === caseId)
      if (evalCase === undefined) throw new TypeError("fixture case unavailable")
      const expectedIdentityDigest = options.exactExpectedIdentity
        ? deriveLocalAaExpectedPublicIdentityDigest({
            runId: enrollment.aa_run_id,
            logicalStage: "held_in",
            arm,
            armPosition,
            caseId,
            configDigest: enrollment.project_config.content_digest,
            harness: {
              harnessVersion: enrollment.harness.harness_version,
              manifest: enrollment.harness.manifest,
            },
            traceDigest: AA_DIGEST_B,
            verifier: {
              verifierId: evalCase.verifier.verifier_id,
              verifierDigest: evalCase.verifier.verifier_digest,
              verifierRuntimeDigest: calculateVerifierRuntimeDigest({
                verifierLogicDigest: evalCase.verifier.verifier_digest,
                imageRepoDigest: verifierPlan.image_repo_digest,
                executable: verifierPlan.executable,
                argv: verifierPlan.argv,
              }),
            },
            evalsetDigest: enrollment.approved.evalset.content_digest,
            splitPolicyDigest: enrollment.approved.partition_receipt.split_policy_digest,
            assignmentDigest: enrollment.approved.partition_receipt.assignment_digest,
          })
        : `sha256:${"e".repeat(64)}`
      for (const operation of ["runner", "verifier"] as const) {
        const attemptId = deriveLocalAaAttemptId(
          enrollment.aa_run_id,
          armPosition as 0 | 1,
          arm,
          caseId,
          operation,
        )
        const requestDigest = `sha256:${String(containerOrdinal).padStart(64, "0")}`
        const receipt = sealDockerProcessReceipt({
          schema: "goppi.docker_process_receipt.v1",
          evidence_class: "trusted_local_operator_observation",
          attempt_id: attemptId,
          request_digest: requestDigest,
          image_repo_digest: AA_IMAGE,
          image_id: AA_DIGEST_A,
          platform: "linux",
          architecture: "amd64",
          container_id: containerOrdinal.toString(16).padStart(12, "0"),
          termination_reason: "completed",
          exit_code: 0,
          oom_killed: false,
          output_available: true,
          stdout_digest: AA_DIGEST_A,
          stderr_digest: AA_DIGEST_B,
          observed_started_at: "2026-09-13T00:00:00.000Z",
          observed_finished_at: "2026-09-13T00:00:01.000Z",
          duration_ms: 1_000,
        })
        const observation = sealLocalAaProcessObservation(
          {
            schema: "goppi.local_aa_process_observation.v1",
            aa_run_id: enrollment.aa_run_id,
            enrollment_digest: enrollment.content_digest,
            arm,
            arm_position: armPosition,
            case_id: caseId,
            operation,
            receipt,
            request_commitment: {
              schema: "goppi.local_aa_request_commitment.v1",
              request_digest: requestDigest,
              public_identity_digest: AA_DIGEST_A,
              argv_digest: AA_DIGEST_A,
              environment_digest: AA_DIGEST_A,
              stdin_max_bytes: 1,
              stdin_fingerprint: AA_DIGEST_A,
              ...(operation === "verifier"
                ? { expected_public_identity_digest: expectedIdentityDigest }
                : {}),
            },
          },
          LOCAL_AA_GOLDEN_KEY,
        )
        processObservations.push(observation)
        if (operation === "verifier") {
          parsedOutcomes.push(
            sealLocalAaParsedOutcome(
              {
                schema: "goppi.local_aa_parsed_outcome.v1",
                aa_run_id: enrollment.aa_run_id,
                enrollment_digest: enrollment.content_digest,
                arm,
                arm_position: armPosition,
                case_id: caseId,
                verifier_attempt_id: attemptId,
                verifier_observation_digest: observation.content_digest,
                expected_public_identity_digest: expectedIdentityDigest,
                outcome: {
                  schema: "goppi.verifier_outcome.v1",
                  case_id: caseId,
                  run_id: enrollment.aa_run_id,
                  variant_id: arm,
                  split: "held_in",
                  agent: {
                    version: enrollment.harness.harness_version,
                    manifest: enrollment.harness.manifest,
                  },
                  config_hash: enrollment.project_config.content_digest,
                  verifier: {
                    verifier_id: evalCase.verifier.verifier_id,
                    verifier_digest: evalCase.verifier.verifier_digest,
                  },
                  trace_digest: AA_DIGEST_B,
                  evalset_digest: enrollment.approved.evalset.content_digest,
                  split_policy_digest: enrollment.approved.partition_receipt.split_policy_digest,
                  assignment_digest: enrollment.approved.partition_receipt.assignment_digest,
                  outcome: { kind: "binary", value: values[arm][caseIndex] ?? false },
                },
              },
              LOCAL_AA_GOLDEN_KEY,
            ),
          )
        }
        containerOrdinal += 1
      }
    }
  }
  return { processObservations, parsedOutcomes }
}
