import { join } from "node:path"

import { parseStageExecution } from "../../src/application/cycle/boundaries.js"
import { executionBindingDigest } from "../../src/application/cycle/execution-attestation.js"
import type { StageExecutionRequest } from "../../src/application/cycle/service.js"
import type { StageArtifact } from "../../src/artifacts/contracts.js"
import { createFileStageArtifactStore } from "../../src/artifacts/store.js"
import { sealPatchManifestV2 } from "../../src/contracts/patch-manifest-v2.js"
import { calculateEvalsetApprovalReceiptDigest } from "../../src/evalset/authoring.js"
import { partitionEvalset } from "../../src/evalset/split.js"
import { sealGateClaimPolicy } from "../../src/evidence/gate-claim-policy.js"
import {
  type MeasurementReceipt,
  sealMeasurementReceiptReference,
  sealStageExecutionAttestation,
  sealStageStopReceipt,
} from "../../src/measurement/receipts.js"
import { sealStoredArtifactAttestation } from "../../src/measurement/stored-artifact-attestation.js"
import { createPatchManifestV2Payload, DIGEST_A } from "../contracts/fixtures.js"
import { createEvalset } from "../evalset/fixtures.js"
import { createVerifierBundle } from "../evidence/fixtures.js"
import { binaryBundle, runBundle } from "./cycle-verifier-fixtures.js"

export const STAGES = ["same_batch", "held_in", "held_out"] as const
type FixtureEvalset = ReturnType<typeof createEvalset>
const DEFAULT_EVALSET = createEvalset()

export function createFixture(root: string, evalset: FixtureEvalset = DEFAULT_EVALSET) {
  const partition = partitionEvalset(evalset).receipt
  const policy = sealGateClaimPolicy({
    schema: "goppi.gate_claim_policy.v1",
    required_claims: {
      same_batch: [{ claim_id: "catastrophe_absence", effect: "disqualifying" }],
      held_in: [{ claim_id: "target_improvement", effect: "disqualifying" }],
      held_out: [
        { claim_id: "non_regression", effect: "disqualifying" },
        { claim_id: "confirmation_readiness", effect: "validity" },
      ],
    },
  })
  const patch = sealPatchManifestV2(createPatchManifestV2Payload())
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
  const storedArtifactDigests = new Set<string>()
  const fileStore = createFileStageArtifactStore(join(root, ".goppi"))
  const artifactStore = {
    ...fileStore,
    async put(artifact: Parameters<typeof fileStore.put>[0]) {
      await fileStore.put(artifact)
      storedArtifactDigests.add(artifact.content_digest)
    },
  }
  return {
    input: {
      schema: "goppi.manual_cycle_request.v1",
      approved_draft_digest: DIGEST_A,
      patch,
    },
    ports: {
      context: {
        projectFile: join(root, ".goppi", "config.json"),
        projectConfigDigest: DIGEST_A,
        measurementPolicy: {
          schema: "goppi.measurement_policy.v2" as const,
          profile: "stable" as const,
          expected_repeats: 1,
          stable_claims: [
            "catastrophe_absence",
            "target_improvement",
            "non_regression",
            "confirmation_readiness",
            "evaluation_reliability",
            "data_completeness",
            "selection_validity",
          ] as const,
          primary_metric: {
            kind: "paired_binary_task_success_rate" as const,
            success_source: "independent_verifier" as const,
            analysis_unit: "case" as const,
            contrast: "candidate_minus_baseline" as const,
          },
          primary_inference_repeat_index: 0 as const,
          confirmation: { mode: "disabled" as const },
          fixed_horizon: {
            alpha: 0.05,
            minimum_meaningful_improvement: 0.05,
            non_inferiority_margin: 0.99,
            minimum_pairs: 1,
          },
          completeness: { maximum_case_drop_rate: 0 },
          aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
        },
        gatePolicy: policy,
        artifactAttestationKey: Buffer.from("fixture-only-attestation-key"),
      },
      artifactStore,
      storeMeasurementReceipt: async (receipt: MeasurementReceipt) =>
        sealMeasurementReceiptReference({
          schema: "goppi.measurement_receipt_reference.v1",
          run_id: receipt.run_id,
          stage: receipt.stage,
          stage_input_digest: receipt.stage_input_digest,
          receipt_digest: receipt.content_digest,
          storage_key_digest: DIGEST_A,
        }),
      attestExecution: async (rawExecution: unknown, request: StageExecutionRequest) => {
        const execution = parseStageExecution(rawExecution)
        if (execution.kind !== "completed") throw new TypeError("completed execution required")
        return sealStageExecutionAttestation({
          schema: "goppi.stage_execution_attestation.v1",
          run_id: request.run_id,
          stage: request.stage,
          stage_input_digest: request.stage_input_digest,
          project_config_digest: request.project_config_digest,
          case_ids: execution.baseline.outcomes.map((outcome) => outcome.case_id),
          baseline: {
            evidence_digest: execution.baseline.content_digest,
            trace_digest: execution.baseline.trace_digest,
            binding_digest: executionBindingDigest(execution.baseline),
          },
          candidate: {
            evidence_digest: execution.candidate.content_digest,
            trace_digest: execution.candidate.trace_digest,
            binding_digest: executionBindingDigest(execution.candidate),
          },
        })
      },
      attestStoredArtifact: async (artifact: StageArtifact) =>
        storedArtifactDigests.has(artifact.content_digest)
          ? sealStoredArtifactAttestation(
              {
                schema: "goppi.stored_artifact_attestation.v1",
                run_id: artifact.run_id,
                stage: artifact.stage,
                stage_input_digest: artifact.stage_input_digest,
                artifact_digest: artifact.content_digest,
                ledger_digest: DIGEST_A,
              },
              Buffer.from("fixture-only-attestation-key"),
            )
          : false,
      loadApproved: async () => ({
        evalset,
        partition,
        authoring: {
          schema: "goppi.authoring_view.v1" as const,
          evalset_digest: partition.evalset_digest,
          split_policy_digest: partition.split_policy_digest,
          assignment_digest: partition.assignment_digest,
          cases: evalset.cases.filter((evalCase) =>
            partition.explore_case_ids.includes(evalCase.case_id),
          ),
        },
        receipt: {
          ...approvalPayload,
          content_digest: calculateEvalsetApprovalReceiptDigest(approvalPayload),
        },
      }),
      executeStage: async ({ stage, run_id }: StageExecutionRequest) =>
        completedStage(stage, run_id, evalset),
    },
  }
}

export function completedStage(
  stage: (typeof STAGES)[number],
  runId: string,
  evalset: FixtureEvalset = DEFAULT_EVALSET,
) {
  const partition = partitionEvalset(evalset).receipt
  const caseIds = stage === "held_out" ? partition.confirm_case_ids : partition.explore_case_ids
  const baseline = createVerifierBundle("baseline", {
    stage,
    evalsetDigest: evalset.content_digest,
    splitPolicyDigest: partition.split_policy_digest,
    assignmentDigest: partition.assignment_digest,
    caseIds,
  })
  return {
    kind: "completed" as const,
    baseline: runBundle(stage === "held_in" ? binaryBundle(baseline, false) : baseline, runId),
    candidate: runBundle(
      createVerifierBundle("candidate", {
        stage,
        evalsetDigest: evalset.content_digest,
        splitPolicyDigest: partition.split_policy_digest,
        assignmentDigest: partition.assignment_digest,
        caseIds,
      }),
      runId,
    ),
  }
}

export function stoppedStage(
  request: Readonly<{
    readonly run_id: string
    readonly stage: (typeof STAGES)[number]
    readonly stage_input_digest: string
  }>,
  reason: "partial" | "budget" | "hard_failure",
  hardFailures: readonly ("budget_exceeded" | "write_outside_harness" | "evalset_access")[],
) {
  return {
    kind: "stopped" as const,
    receipt: sealStageStopReceipt({
      schema: "goppi.stage_stop_receipt.v1",
      run_id: request.run_id,
      stage: request.stage,
      stage_input_digest: request.stage_input_digest,
      reason,
      hard_failures: hardFailures,
      limitations: [`${reason} fixture`],
    }),
  }
}

export function signal(claimId: string) {
  return {
    kind: "reliability" as const,
    claim_id: claimId,
    read: "pass" as const,
    method: "fixture-provider-v1",
    score: 1,
  }
}
