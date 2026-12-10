import { z } from "zod"

import type { StageArtifact } from "../../artifacts/contracts.js"
import type { VerifierEvidenceBundle } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { PatchManifestV2 } from "../../contracts/patch-manifest-v2.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import { EvalsetApprovalReceiptSchema } from "../../evalset/authoring.js"
import { createAuthoringView, verifyPartitionReceipt } from "../../evalset/split.js"
import { partitionForDevelopmentStage } from "../../evalset/stage-partition.js"
import type { ApprovedEvalsetBundle } from "../../evalset/storage.js"
import { AuthoringViewSchema, EvalsetSchema, PartitionReceiptSchema } from "../../evalset/types.js"
import type { GateClaimPolicy } from "../../evidence/gate-claim-policy.js"
import { evaluateAcceptance } from "../../gates/evaluate-acceptance.js"
import {
  calculateMeasurementPolicyDigest,
  type MeasurementPolicy,
} from "../../measurement/policy.js"
import {
  type CompletedStageExecution,
  type ManualCycleRequest,
  ManualCycleRequestSchema,
  type StageExecutionResult,
  StageExecutionResultSchema,
} from "./contracts.js"
import { CycleError } from "./errors.js"
import type { CycleMachineState } from "./state-machine.js"

const RUN_DIGEST_DOMAIN = "goppi:manual-cycle-run:v1"
const STAGE_INPUT_DIGEST_DOMAIN = "goppi:manual-cycle-stage-input:v1"

const CycleProbeSchema = z
  .object({ max_iterations: z.unknown().optional(), stages: z.array(z.unknown()).optional() })
  .passthrough()

const ApprovedBundleSchema = z
  .object({
    evalset: EvalsetSchema,
    receipt: EvalsetApprovalReceiptSchema,
    partition: PartitionReceiptSchema,
    authoring: AuthoringViewSchema,
  })
  .strict()
  .readonly()

export function parseCycleRequest(input: unknown): ManualCycleRequest {
  const probe = CycleProbeSchema.safeParse(input)
  if (probe.success) {
    if (probe.data.max_iterations !== undefined && probe.data.max_iterations !== 1) {
      throw new CycleError("MAX_ITERATIONS_EXCEEDED")
    }
    if (probe.data.stages?.includes("sealed_test")) {
      throw new CycleError("UNSUPPORTED_STAGE", { stage: "sealed_test" })
    }
  }
  const parsed = ManualCycleRequestSchema.safeParse(input)
  if (!parsed.success) {
    throw new CycleError("CYCLE_INPUT_INVALID", {}, { cause: parsed.error })
  }
  return parsed.data
}

export function parseStageExecution(input: unknown): StageExecutionResult {
  const parsed = StageExecutionResultSchema.safeParse(input)
  if (!parsed.success) {
    throw new CycleError("STAGE_RESULT_INVALID", {}, { cause: parsed.error })
  }
  return parsed.data
}

export async function loadAndVerifyApproved(
  request: ManualCycleRequest,
  projectFile: string,
  load: (projectFile: string, draftDigest: string) => Promise<unknown>,
): Promise<ApprovedEvalsetBundle> {
  const parsed = ApprovedBundleSchema.safeParse(
    await load(projectFile, request.approved_draft_digest),
  )
  if (!parsed.success) {
    throw new CycleError("APPROVED_EVALSET_INVALID", {}, { cause: parsed.error })
  }
  const approved = parsed.data
  try {
    verifyPartitionReceipt(approved.evalset, approved.partition)
  } catch (cause) {
    throw new CycleError("APPROVED_EVALSET_INVALID", {}, { cause })
  }
  const expectedAuthoring = createAuthoringView(approved.evalset)
  const valid =
    approved.receipt.draft_digest === request.approved_draft_digest &&
    approved.receipt.evalset_digest === approved.evalset.content_digest &&
    approved.receipt.assignment_digest === approved.partition.assignment_digest &&
    canonicalJson(approved.authoring) === canonicalJson(expectedAuthoring)
  if (!valid) throw new CycleError("APPROVED_EVALSET_INVALID")
  return approved
}

type RunIdentityInput = Readonly<{
  request: ManualCycleRequest
  approval: ApprovedEvalsetBundle["receipt"]
  projectConfigDigest: string
  gatePolicy: GateClaimPolicy
  measurementPolicy: MeasurementPolicy
}>

export function calculateRunId(input: RunIdentityInput): string {
  return calculateLengthPrefixedSha256([
    input.request.schema === "goppi.manual_cycle_request.v2"
      ? "goppi:manual-cycle-run:v2"
      : RUN_DIGEST_DOMAIN,
    input.projectConfigDigest,
    input.request.approved_draft_digest,
    input.approval.content_digest,
    input.request.patch.content_digest,
    input.gatePolicy.content_digest,
    calculateMeasurementPolicyDigest(input.measurementPolicy),
    "proposed",
    ...(input.request.schema === "goppi.manual_cycle_request.v2"
      ? [input.request.execution_identity_digest]
      : []),
  ])
}

export function calculateStageInputDigest(
  runId: string,
  stage: DevelopmentStage,
  state: CycleMachineState,
): string {
  return calculateLengthPrefixedSha256([
    STAGE_INPUT_DIGEST_DOMAIN,
    runId,
    stage,
    state.lifecycle,
    state.previous_artifact_digest ?? "none",
  ])
}

export function verifyStageProvenance(
  execution: CompletedStageExecution,
  approved: ApprovedEvalsetBundle,
  patch: PatchManifestV2,
  configDigest: string,
  stage: DevelopmentStage,
): void {
  const expectedCases = approved.partition.assignments
    .filter((assignment) => assignment.split === partitionForDevelopmentStage(stage))
    .map((assignment) => assignment.case_id)
    .sort(compareText)
  const pairs =
    execution.kind === "completed"
      ? [{ baseline: execution.baseline, candidate: execution.candidate }]
      : execution.repeats
  const valid = pairs.every((pair) => {
    return (
      validBundle(
        pair.baseline,
        "baseline",
        patch.parent,
        execution.kind === "completed_repeats",
      ) &&
      validBundle(
        pair.candidate,
        "candidate",
        patch.candidate,
        execution.kind === "completed_repeats",
      )
    )
  })
  if (!valid) throw new CycleError("STAGE_RESULT_INVALID", { reason: "stale_provenance" })

  function validBundle(
    bundle: VerifierEvidenceBundle,
    variant: "baseline" | "candidate",
    harness: PatchManifestV2["parent"] | PatchManifestV2["candidate"],
    verifyFullProvenance: boolean,
  ): boolean {
    const actualCases = bundle.outcomes.map((outcome) => outcome.case_id).sort(compareText)
    return (
      bundle.evalset_digest === approved.evalset.content_digest &&
      bundle.split_policy_digest === approved.partition.split_policy_digest &&
      bundle.assignment_digest === approved.partition.assignment_digest &&
      sameValues(actualCases, expectedCases) &&
      bundle.outcomes.every((outcome) => {
        const evalCase = approved.evalset.cases.find(
          (candidate) => candidate.case_id === outcome.case_id,
        )
        return (
          outcome.split === stage &&
          outcome.config_hash === configDigest &&
          (!verifyFullProvenance ||
            (outcome.variant_id === variant &&
              outcome.agent.version === harness.harness_version &&
              canonicalJson(outcome.agent.manifest) === canonicalJson(harness.manifest) &&
              evalCase?.verifier.verifier_id === outcome.verifier.verifier_id &&
              evalCase.verifier.verifier_digest === outcome.verifier.verifier_digest))
        )
      })
    )
  }
}

export function verifyReusableStageArtifact(
  request: ManualCycleRequest,
  approved: ApprovedEvalsetBundle,
  gatePolicy: GateClaimPolicy,
  artifact: StageArtifact,
  expected: Readonly<{
    readonly runId: string
    readonly stage: DevelopmentStage
    readonly stageInputDigest: string
    readonly state: CycleMachineState
    readonly projectConfigDigest: string
    readonly measurementPolicy: MeasurementPolicy
  }>,
): void {
  const identityMatches =
    artifact.run_id === expected.runId &&
    artifact.stage === expected.stage &&
    artifact.stage_input_digest === expected.stageInputDigest &&
    artifact.from_state === expected.state.lifecycle
  if (!identityMatches) throw new CycleError("STALE_CYCLE_INPUT", { stage: expected.stage })
  if (artifact.status === "closed") {
    const rejected = artifact.classification === "rejected"
    const receipt = artifact.stop_receipt
    const expectedReason =
      receipt.reason === "partial"
        ? "partial_stage"
        : receipt.reason === "budget"
          ? "budget_stop"
          : "hard_failure"
    const semanticsMatch =
      artifact.next_state === (rejected ? "rejected" : expected.state.lifecycle) &&
      rejected === artifact.hard_failures.length > 0 &&
      receipt.run_id === expected.runId &&
      receipt.stage === expected.stage &&
      receipt.stage_input_digest === expected.stageInputDigest &&
      artifact.reason_codes[0] === expectedReason &&
      canonicalJson(artifact.hard_failures) === canonicalJson(receipt.hard_failures) &&
      canonicalJson(artifact.limitations) === canonicalJson(receipt.limitations) &&
      artifact.decision.human_review === "required" &&
      artifact.decision.merge_authorized === false &&
      artifact.decision.revert_authorized === false
    if (!semanticsMatch) throw new CycleError("STALE_CYCLE_INPUT", { stage: expected.stage })
    return
  }

  const evidenceMatches =
    artifact.evidence.patch_id === request.patch.patch_id &&
    artifact.evidence.patch_manifest_digest === request.patch.content_digest &&
    artifact.evidence.claim_policy_digest === gatePolicy.content_digest &&
    artifact.evidence.provenance.evalset_digest === approved.evalset.content_digest &&
    artifact.evidence.provenance.split_policy_digest === approved.partition.split_policy_digest &&
    artifact.evidence.provenance.assignment_digest === approved.partition.assignment_digest &&
    artifact.evidence.provenance.config_hash === expected.projectConfigDigest &&
    artifact.measurement_receipt.measurement_policy_digest ===
      calculateMeasurementPolicyDigest(expected.measurementPolicy)
  const repeatsMatch =
    artifact.schema === "goppi.cycle_stage_artifact.v1" ||
    (artifact.measurement_receipt.schema === "goppi.measurement_receipt.v2" &&
      artifact.execution_attestation.schema === "goppi.stage_execution_attestation.v2" &&
      artifact.measurement_receipt.repeats.length === expected.measurementPolicy.expected_repeats &&
      artifact.execution_attestation.expected_repeats ===
        expected.measurementPolicy.expected_repeats &&
      artifact.measurement_receipt.repeat_set_digest ===
        artifact.execution_attestation.repeat_set_digest &&
      canonicalJson(artifact.measurement_receipt.repeats) ===
        canonicalJson(artifact.execution_attestation.repeats))
  const expectedDecision = evaluateAcceptance({
    schema: "goppi.gate_evaluation_request.v1",
    policy: gatePolicy,
    evidence: artifact.evidence,
    current_state: expected.state.lifecycle,
  })
  if (
    !evidenceMatches ||
    !repeatsMatch ||
    canonicalJson(expectedDecision) !== canonicalJson(artifact.decision)
  ) {
    throw new CycleError("STALE_CYCLE_INPUT", { stage: expected.stage })
  }
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
