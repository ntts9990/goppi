import { sealStageArtifact } from "../../src/artifacts/contracts.js"
import { calculateEvidenceBundleV2Digest } from "../../src/evidence/evidence-digest.js"
import { sealAcceptanceDecision } from "../../src/gates/decision-contract.js"
import {
  sealMeasurementReceipt,
  sealMeasurementReceiptReference,
  sealStageExecutionAttestation,
  sealStageStopReceipt,
} from "../../src/measurement/receipts.js"

import {
  accounting,
  DIGEST_A,
  DIGEST_B,
  DIGEST_C,
  missingnessSensitivity,
  RUN_ID,
} from "./render-fixture-primitives.js"

export function evaluated(
  stage: "same_batch" | "held_in" | "held_out",
  classification: "screened" | "confirmed" | "rejected",
  regression = false,
  options: Readonly<{
    observations?: Readonly<{
      tasks: number
      runs_per_task: number
      paired: number
      missing: number
    }>
    accounting?: ReturnType<typeof accounting>
    missingnessSensitivity?: ReturnType<typeof missingnessSensitivity>
  }> = {},
) {
  const signal =
    stage === "held_out"
      ? {
          kind: "interval" as const,
          claim_id: "non_regression",
          read: regression ? ("fail" as const) : ("pass" as const),
          method: "paired_binary_score_v1",
          estimand: "candidate_minus_baseline_binary_success_rate",
          estimate: regression ? -0.2 : 0.2,
          interval: { level: 0.95, low: regression ? -0.4 : -0.1, high: regression ? -0.1 : 0.5 },
        }
      : {
          kind: "reliability" as const,
          claim_id: stage === "same_batch" ? "catastrophe_absence" : "target_improvement",
          read: "pass" as const,
          method: "fixture_provider_v1",
          score: 1,
        }
  const sequential = {
    kind: "sequential" as const,
    claim_id: "selection_validity",
    read: "not_measured" as const,
    method: "experimental_e_process_v1",
    e_value: 1,
    null_id: "mean_delta_le_zero",
    stop_reason: "complete" as const,
    observations_used: 4,
    cost_used: 3,
  }
  const evidencePayload = {
    schema: "goppi.evidence.v2" as const,
    patch_id: "patch-1",
    patch_manifest_digest: DIGEST_A,
    claim_policy_digest: DIGEST_B,
    baseline: { variant_id: "baseline", verifier_evidence_digest: DIGEST_A },
    candidate: { variant_id: "candidate", verifier_evidence_digest: DIGEST_B },
    basis: stage,
    provenance: {
      evalset_digest: DIGEST_A,
      split_policy_digest: DIGEST_B,
      assignment_digest: DIGEST_C,
      config_hash: RUN_ID,
    },
    observations: options.observations ?? { tasks: 4, runs_per_task: 1, paired: 4, missing: 0 },
    signals: [signal, sequential],
    hard_failures: [],
    limitations: [],
  }
  const evidence = {
    ...evidencePayload,
    content_digest: calculateEvidenceBundleV2Digest(evidencePayload),
  }
  const decision = sealAcceptanceDecision({
    schema: "goppi.acceptance_decision.v1",
    patch_id: "patch-1",
    stage,
    classification,
    from_state: stage === "held_out" ? "screened" : "proposed",
    next_state:
      classification === "confirmed"
        ? "confirmed"
        : classification === "rejected"
          ? "rejected"
          : "screened",
    evidence_digest: evidence.content_digest,
    claim_policy_digest: DIGEST_B,
    reason_codes: classification === "confirmed" ? ["stage_confirmed"] : ["stage_screened"],
    human_review: "required",
    merge_authorized: false,
  })
  const executionAttestation = sealStageExecutionAttestation({
    schema: "goppi.stage_execution_attestation.v1",
    run_id: RUN_ID,
    stage,
    stage_input_digest: DIGEST_C,
    project_config_digest: RUN_ID,
    case_ids: ["case-1"],
    baseline: { evidence_digest: DIGEST_A, trace_digest: DIGEST_A, binding_digest: DIGEST_A },
    candidate: { evidence_digest: DIGEST_B, trace_digest: DIGEST_B, binding_digest: DIGEST_B },
  })
  const receiptAccounting = options.accounting ?? accounting()
  const measurementReceipt = sealMeasurementReceipt({
    schema: "goppi.measurement_receipt.v1",
    run_id: RUN_ID,
    stage,
    stage_input_digest: DIGEST_C,
    baseline_evidence_digest: DIGEST_A,
    candidate_evidence_digest: DIGEST_B,
    project_config_digest: RUN_ID,
    measurement_policy_digest: DIGEST_A,
    measurement_request_digest: DIGEST_A,
    measurement_output_digest: DIGEST_B,
    observations: evidence.observations,
    accounting: receiptAccounting,
    missingness_sensitivity:
      options.missingnessSensitivity ?? missingnessSensitivity(receiptAccounting),
    confirmation_readiness: {
      read: "not_measured",
      reasons: ["confirmation_disabled"],
      power_guaranteed: false,
    },
    signals: evidence.signals,
    limitations: evidence.limitations,
  })
  const measurementReference = sealMeasurementReceiptReference({
    schema: "goppi.measurement_receipt_reference.v1",
    run_id: RUN_ID,
    stage,
    stage_input_digest: DIGEST_C,
    receipt_digest: measurementReceipt.content_digest,
    storage_key_digest: DIGEST_C,
  })
  return sealStageArtifact({
    schema: "goppi.cycle_stage_artifact.v1",
    run_id: RUN_ID,
    stage,
    stage_input_digest: DIGEST_C,
    status: "evaluated",
    execution_attestation: executionAttestation,
    measurement_receipt: measurementReceipt,
    measurement_reference: measurementReference,
    from_state: decision.from_state,
    next_state: decision.next_state,
    evidence,
    decision,
    authority: { human_review: "required", merge_authorized: false, revert_authorized: false },
  })
}

export function closed(classification: "indeterminate" | "rejected") {
  const stopReceipt = sealStageStopReceipt({
    schema: "goppi.stage_stop_receipt.v1",
    run_id: RUN_ID,
    stage: "same_batch",
    stage_input_digest: DIGEST_C,
    reason: classification === "rejected" ? "hard_failure" : "partial",
    hard_failures: classification === "rejected" ? ["write_outside_harness"] : [],
    limitations: ["fixture limitation"],
  })
  return sealStageArtifact({
    schema: "goppi.cycle_stage_artifact.v1",
    run_id: RUN_ID,
    stage: "same_batch",
    stage_input_digest: DIGEST_C,
    status: "closed",
    from_state: "proposed",
    next_state: classification === "rejected" ? "rejected" : "proposed",
    classification,
    stop_receipt: stopReceipt,
    reason_codes: [classification === "rejected" ? "hard_failure" : "partial_stage"],
    hard_failures: stopReceipt.hard_failures,
    limitations: stopReceipt.limitations,
    decision: { human_review: "required", merge_authorized: false, revert_authorized: false },
  })
}
