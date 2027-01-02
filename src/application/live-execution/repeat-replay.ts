import type { StageArtifact } from "../../artifacts/contracts.js"
import { type VerifierEvidenceBundle, VerifierEvidenceBundleSchema } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import { partitionForDevelopmentStage } from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import { MeasurementReceiptSchema } from "../../measurement/receipts.js"
import { calculateRepeatRunId } from "../../measurement/repeat-evidence.js"
import { type ReadProjectFileOptions, readProjectFile } from "../../project/artifacts.js"
import { ProjectConfigSchema } from "../../project/contracts.js"
import { loadStoredProposal } from "../../proposals/load.js"
import { verifyStageProvenance } from "../cycle/boundaries.js"
import { verifyExecutionAttestation } from "../cycle/execution-attestation.js"
import { calculateLocalAttemptId } from "./attempt-identity.js"
import {
  isLocalNativeCyclePlan,
  type LocalCyclePlan,
  loadLocalCyclePlan,
  localPlanRequiresHoldoutReceipt,
} from "./local-plan.js"
import type { LocalRunResult } from "./run-store.js"

export type AuthenticatedPairedStageRepeat = Readonly<{
  repeatIndex: number
  repeatRunId: string
  proof: "v1_primary_only" | "v2_attested_repeat"
  baseline: VerifierEvidenceBundle
  candidate: VerifierEvidenceBundle
}>

export type AuthenticatedPairedStageEvidence = Readonly<{
  stage: Exclude<StageArtifact, { status: "closed" }>["stage"]
  stageRunId: string
  stageInputDigest: string
  plannedCaseIds: readonly string[]
  repeats: readonly AuthenticatedPairedStageRepeat[]
}>

/** Receives each stage that the replay authenticated, so that a caller reads no file a second time. */
type VisitStage = (evidence: AuthenticatedPairedStageEvidence) => void

/** Whether authenticated stage bundles, including non-primary repeats, claim candidate failure. */
export function hasCandidateCodeFailureClaimInRepeatedEvidence(
  repeats: readonly Pick<AuthenticatedPairedStageRepeat, "baseline" | "candidate">[],
): boolean {
  return repeats.some((repeat) =>
    [repeat.baseline, repeat.candidate].some((bundle) =>
      bundle.outcomes.some(
        ({ outcome }) =>
          (outcome.kind === "unknown" || outcome.kind === "indeterminate") &&
          outcome.reason === "agent_answer" &&
          outcome.detail === "candidate_code_failed",
      ),
    ),
  )
}

export type PairedStageEvidenceContext = Awaited<ReturnType<typeof loadContext>>

/** Authenticates the persisted stage bundles before checking any candidate-failure claim. */
export async function findCandidateCodeFailureClaimInLocalRunEvidence(input: {
  readonly projectRoot: string
  readonly planDigest: string
  readonly backend: "native" | "docker"
  readonly cycle: LocalRunResult["cycle"]
  readonly readOptions?: ReadProjectFileOptions
  readonly loadedPlan?: LocalCyclePlan
  readonly deadline?: number
  readonly visitStage?: VisitStage | undefined
}): Promise<boolean> {
  const options = input.readOptions ?? {}
  checkDeadline(input.deadline)
  if (
    input.loadedPlan !== undefined &&
    (input.loadedPlan.content_digest !== input.planDigest ||
      !localPlanMatchesBackend(input.loadedPlan, input.backend))
  )
    throw new Error("LOCAL_REPEAT_PLAN_MISMATCH")
  const context = await loadContext(
    input.projectRoot,
    input.planDigest,
    options,
    input.loadedPlan,
    input.backend,
  )
  checkDeadline(input.deadline)
  const expectedRepeats =
    input.cycle.schema === "goppi.manual_cycle_result.v2" ? input.cycle.expected_repeats : 1
  if (expectedRepeats !== context.plan.repeats) throw new Error("LOCAL_REPEAT_PLAN_MISMATCH")
  return scanCandidateCodeFailureClaims(
    input.projectRoot,
    input.cycle,
    context,
    options,
    input.deadline,
    input.visitStage,
  )
}

/** Reopens paired evidence and repeat observations without execution or credential access. */
export async function verifyLocalRepeatedEvidence(
  root: string,
  result: LocalRunResult,
  options: ReadProjectFileOptions = {},
  loadedPlan?: LocalCyclePlan,
  visitStage?: VisitStage,
): Promise<void> {
  const plan = await loadAndVerifyRunPlan(root, result, options, loadedPlan)
  if (result.cycle.schema === "goppi.manual_cycle_result.v2") {
    await verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim(
      root,
      result,
      options,
      plan,
      visitStage,
    )
    return
  }
  await findCandidateCodeFailureClaimInLocalRunEvidence({
    projectRoot: root,
    planDigest: result.reservation.plan_digest,
    backend: result.reservation.backend ?? "docker",
    cycle: result.cycle,
    readOptions: options,
    loadedPlan: plan,
    visitStage,
  })
}

/** Returns whether any authenticated primary or repeated bundle claims candidate-code failure. */
export async function verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim(
  root: string,
  result: LocalRunResult,
  options: ReadProjectFileOptions = {},
  loadedPlan?: LocalCyclePlan,
  visitStage?: VisitStage,
): Promise<boolean> {
  const repeated = result.cycle.schema === "goppi.manual_cycle_result.v2"
  const receiptPlan = await loadAndVerifyRunPlan(root, result, options, loadedPlan)
  const context = await loadContext(
    root,
    result.reservation.plan_digest,
    options,
    receiptPlan,
    result.reservation.backend ?? "docker",
  )
  const { plan, approved } = context
  const expectedRepeats = repeated ? result.cycle.expected_repeats : 1
  if (expectedRepeats !== plan.repeats) throw new Error("LOCAL_REPEAT_PLAN_MISMATCH")
  const hasCandidateFailureClaim = await scanCandidateCodeFailureClaims(
    root,
    result.cycle,
    context,
    options,
    undefined,
    visitStage,
  )
  if (!repeated) return hasCandidateFailureClaim
  for (const observation of result.observations) {
    const stage = result.cycle.stage_artifacts.find(
      (artifact) => artifact.stage === observation.stage,
    )
    if (
      stage === undefined ||
      !("repeat_index" in observation) ||
      observation.repeat_index >= plan.repeats
    )
      throw new Error("LOCAL_REPEAT_OBSERVATION_MISMATCH")
    const runId = calculateRepeatRunId({
      runId: result.cycle.run_id,
      stage: observation.stage,
      stageInputDigest: stage.stage_input_digest,
      repeatIndex: observation.repeat_index,
    })
    const attemptId = calculateLocalAttemptId(
      { run_id: result.cycle.run_id, stage: observation.stage },
      observation.variant,
      observation.case_id,
      observation.operation,
      { runId },
      result.reservation.backend,
    )
    if (
      observation.repeat_run_id !== runId ||
      observation.receipt.attempt_id !== attemptId ||
      !approved.partition.assignments.some(
        (assignment) =>
          assignment.case_id === observation.case_id &&
          assignment.split === partitionForDevelopmentStage(observation.stage),
      )
    ) {
      throw new Error("LOCAL_REPEAT_OBSERVATION_MISMATCH")
    }
  }
  return hasCandidateFailureClaim
}

async function loadAndVerifyRunPlan(
  root: string,
  result: LocalRunResult,
  options: ReadProjectFileOptions,
  loadedPlan?: LocalCyclePlan,
): Promise<LocalCyclePlan> {
  const backend = result.reservation.backend ?? "docker"
  if (
    loadedPlan !== undefined &&
    (loadedPlan.content_digest !== result.reservation.plan_digest ||
      !localPlanMatchesBackend(loadedPlan, backend))
  )
    throw new Error("LOCAL_REPEAT_PLAN_MISMATCH")
  const plan =
    loadedPlan ?? (await loadLocalCyclePlan(root, result.reservation.plan_digest, backend, options))
  const planRequiresHoldout = localPlanRequiresHoldoutReceipt(plan)
  const resultRequiresHoldout = result.reservation.result_contract.holdout_exposure === "required"
  if (planRequiresHoldout !== resultRequiresHoldout) throw new Error("LOCAL_REPEAT_PLAN_MISMATCH")
  const repeated = result.cycle.schema === "goppi.manual_cycle_result.v2"
  const expectedRepeats = repeated ? result.cycle.expected_repeats : 1
  if (plan.repeats > 1 !== repeated || expectedRepeats !== plan.repeats)
    throw new Error("LOCAL_REPEAT_PLAN_MISMATCH")
  return plan
}

async function scanCandidateCodeFailureClaims(
  projectRoot: string,
  cycle: LocalRunResult["cycle"],
  context: PairedStageEvidenceContext,
  options: ReadProjectFileOptions,
  deadline?: number,
  visitStage?: VisitStage,
): Promise<boolean> {
  let hasCandidateFailureClaim = false
  for (const stage of cycle.stage_artifacts) {
    if (stage.status === "closed") continue
    const evidence = await readAuthenticatedPairedStageEvidence({
      projectRoot,
      stage,
      context,
      readOptions: options,
      ...(deadline === undefined ? {} : { deadline }),
    })
    visitStage?.(evidence)
    hasCandidateFailureClaim ||= hasCandidateCodeFailureClaimInRepeatedEvidence(evidence.repeats)
  }
  return hasCandidateFailureClaim
}

function localPlanMatchesBackend(plan: LocalCyclePlan, backend: "native" | "docker"): boolean {
  return isLocalNativeCyclePlan(plan) === (backend === "native")
}

async function readBundle(root: string, digest: string, options: ReadProjectFileOptions = {}) {
  const bundle = VerifierEvidenceBundleSchema.parse(
    JSON.parse(
      await readProjectFile(
        root,
        `.goppi/evidence/verifier/${DigestSchema.parse(digest).slice(7)}.json`,
        options,
      ),
    ),
  )
  if (bundle.content_digest !== digest) throw new Error("LOCAL_REPEAT_BUNDLE_MISMATCH")
  return bundle
}

export async function verifyLocalRepeatedStageEvidence(
  root: string,
  planDigest: string,
  stage: StageArtifact,
  backend: "native" | "docker" = "docker",
): Promise<void> {
  if (stage.schema !== "goppi.cycle_stage_artifact.v2") return
  await readAuthenticatedPairedStageEvidence({
    projectRoot: root,
    stage,
    context: await loadContext(root, planDigest, {}, undefined, backend),
  })
}

/**
 * Reopens one evaluated stage's exact v1/v2 arm bundles and validates their stored
 * attestation, provenance and measurement closure. This is the shared semantic owner for
 * product projections and repository-study adapters; callers add their own run-level scope.
 */
export async function readAuthenticatedPairedStageEvidence(input: {
  readonly projectRoot: string
  readonly stage: Exclude<StageArtifact, { status: "closed" }>
  readonly context: PairedStageEvidenceContext
  readonly readOptions?: ReadProjectFileOptions
  readonly deadline?: number
}): Promise<AuthenticatedPairedStageEvidence> {
  const { projectRoot, stage, context } = input
  const options = input.readOptions ?? {}
  checkDeadline(input.deadline)
  const { plan, approved, proposal, config } = context
  if (
    stage.measurement_receipt.measurement_policy_digest !== plan.measurement_policy_digest ||
    stage.evidence.claim_policy_digest !== plan.gate_policy_digest ||
    stage.evidence.patch_manifest_digest !== proposal.manifest.content_digest
  )
    throw new Error("LOCAL_REPEAT_POLICY_MISMATCH")

  const plannedCaseIds = approved.partition.assignments
    .filter((assignment) => assignment.split === partitionForDevelopmentStage(stage.stage))
    .map((assignment) => assignment.case_id)
  const repeats: AuthenticatedPairedStageRepeat[] = []
  const attestation = stage.execution_attestation
  if (attestation.schema === "goppi.stage_execution_attestation.v1") {
    const [baseline, candidate] = await Promise.all([
      readBundle(projectRoot, attestation.baseline.evidence_digest, options),
      readBundle(projectRoot, attestation.candidate.evidence_digest, options),
    ])
    repeats.push({
      repeatIndex: 0,
      repeatRunId: stage.run_id,
      proof: "v1_primary_only",
      baseline,
      candidate,
    })
  } else {
    for (const entry of attestation.repeats) {
      checkDeadline(input.deadline)
      const [baseline, candidate] = await Promise.all([
        readBundle(projectRoot, entry.baseline.evidence_digest, options),
        readBundle(projectRoot, entry.candidate.evidence_digest, options),
      ])
      repeats.push({
        repeatIndex: entry.repeat_index,
        repeatRunId: entry.repeat_run_id,
        proof: "v2_attested_repeat",
        baseline,
        candidate,
      })
    }
  }
  checkDeadline(input.deadline)
  const execution =
    attestation.schema === "goppi.stage_execution_attestation.v1"
      ? {
          kind: "completed" as const,
          baseline: requiredRepeat(repeats).baseline,
          candidate: requiredRepeat(repeats).candidate,
        }
      : {
          kind: "completed_repeats" as const,
          repeats: repeats.map((repeat) => ({
            repeat_index: repeat.repeatIndex,
            repeat_run_id: repeat.repeatRunId,
            baseline: repeat.baseline,
            candidate: repeat.candidate,
          })),
        }
  verifyStageProvenance(execution, approved, proposal.manifest, config.content_digest, stage.stage)
  verifyExecutionAttestation(execution, attestation, {
    runId: stage.run_id,
    stage: stage.stage,
    stageInputDigest: stage.stage_input_digest,
    projectConfigDigest: config.content_digest,
    caseIds: plannedCaseIds,
    expectedRepeats: plan.repeats,
  })
  verifyApprovedVerifierIdentities(repeats, approved.evalset.cases)

  const digest = stage.measurement_reference.receipt_digest
  const receipt = MeasurementReceiptSchema.parse(
    JSON.parse(
      await readProjectFile(
        projectRoot,
        `.goppi/evidence/measurements/${DigestSchema.parse(digest).slice(7)}.json`,
        options,
      ),
    ),
  )
  if (
    (plan.measurement_policy.schema === "goppi.measurement_policy.v2" &&
      receipt.missingness_sensitivity?.worst_case_interval === null) ||
    receipt.content_digest !== digest ||
    canonicalJson(receipt) !== canonicalJson(stage.measurement_receipt)
  )
    throw new Error("LOCAL_REPEAT_MEASUREMENT_MISMATCH")
  checkDeadline(input.deadline)
  return Object.freeze({
    stage: stage.stage,
    stageRunId: stage.run_id,
    stageInputDigest: stage.stage_input_digest,
    plannedCaseIds: Object.freeze(plannedCaseIds),
    repeats: Object.freeze(repeats),
  })
}

async function loadContext(
  root: string,
  planDigest: string,
  options: ReadProjectFileOptions = {},
  loadedPlan?: LocalCyclePlan,
  backend: "native" | "docker" = "docker",
) {
  const plan = loadedPlan ?? (await loadLocalCyclePlan(root, planDigest, backend, options))
  const approved = await loadApprovedEvalset(
    `${root}/goppi.project.json`,
    plan.approved_draft,
    options,
  )
  const proposal = await loadStoredProposal(root, plan.proposal, options)
  const configInput = await readProjectFile(root, ".goppi/config.json", options)
  const config = ProjectConfigSchema.parse(JSON.parse(configInput))
  return { plan, approved, proposal, config }
}

function requiredRepeat(repeats: readonly AuthenticatedPairedStageRepeat[]) {
  const repeat = repeats[0]
  if (repeat === undefined) throw new Error("LOCAL_REPEAT_STAGE_MISMATCH")
  return repeat
}

function verifyApprovedVerifierIdentities(
  repeats: readonly AuthenticatedPairedStageRepeat[],
  cases: readonly Readonly<{
    case_id: string
    verifier: Readonly<{ verifier_id: string; verifier_digest: string }>
  }>[],
): void {
  const expected = new Map(cases.map((item) => [item.case_id, item.verifier]))
  for (const repeat of repeats)
    for (const bundle of [repeat.baseline, repeat.candidate])
      for (const outcome of bundle.outcomes) {
        const verifier = expected.get(outcome.case_id)
        if (
          verifier === undefined ||
          outcome.verifier.verifier_id !== verifier.verifier_id ||
          outcome.verifier.verifier_digest !== verifier.verifier_digest
        )
          throw new Error("LOCAL_REPEAT_VERIFIER_MISMATCH")
      }
}

function checkDeadline(deadline: number | undefined): void {
  if (deadline !== undefined && performance.now() > deadline)
    throw new Error("LOCAL_REPEAT_READ_LIMIT_EXCEEDED")
}
