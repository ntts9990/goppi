import {
  deriveFinalVerifierArmRunId,
  type FinalVerifierBindingContext,
  FinalVerifierBindingContextSchema,
} from "../../binding/final-verifier-evidence.js"
import type { ExternalVerifierOutcome } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import type { ApprovedEvalsetBundle } from "../../evalset/storage.js"
import type { EvalCase } from "../../evalset/types.js"
import { calculateHarnessManifestDigest } from "../../proposals/digests.js"
import { NativeAttemptIdSchema } from "../../runtime/native-contracts.js"
import { calculateVerifierRuntimeDigest } from "../../verifier/docker-protocol.js"
import {
  calculateLocalVerifierInstructionDigest,
  createFinalVerifierExecutionPlanV2,
  type FinalVerifierExpectedV2,
  type FinalVerifierPlanInputV2,
  finalVerifierInputOverflow,
  inspectFinalVerifierRequestV2,
  type LocalVerifierPlanInputV2,
  localVerifierInputOverflow,
} from "../../verifier/local-protocol.js"
import { calculateNativeVerifierRuntimeDigest } from "../../verifier/native-runtime-identity.js"
import type {
  ArmExecutionIdentity,
  FinalArmBudgetLedger,
  FinalArmExecutionIdentity,
  FinalArmRunner,
} from "./arm-execution-contracts.js"
import type { LocalDockerCycleCaseImage } from "./case-images.js"
import { requiredCaseImage } from "./case-images.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import { LocalDockerStageError } from "./paired-errors.js"
import type { LocalDockerCyclePlan } from "./plan.js"

const PREFLIGHT_TRACE_DIGEST = `sha256:${"0".repeat(64)}`

type ArmVerifierCommon<A extends string, P extends number> = Readonly<{
  approved: ApprovedEvalsetBundle
  privateCases: readonly LocalPrivateCase[]
  arm: A
  armPosition: P
  identity: ArmExecutionIdentity
  verifierVariantIds: readonly string[]
}>

export type ArmVerifierPreflightInput<
  A extends string = string,
  P extends number = number,
> = ArmVerifierCommon<A, P> &
  (
    | Readonly<{
        backend?: "docker"
        verifier: LocalDockerCyclePlan["verifier"]
        caseImages?: readonly LocalDockerCycleCaseImage[]
      }>
    | Readonly<{
        backend: "native"
        verifier: LocalNativeCyclePlan["verifier"]
      }>
  )

export type FinalArmVerifierPreflightInput<
  A extends string = string,
  P extends number = number,
> = Readonly<{
  evaluation: "final"
  finalMaterial: Readonly<{ context: FinalVerifierBindingContext }>
  privateCases: readonly LocalPrivateCase[]
  arm: A
  armPosition: P
  identity: FinalArmExecutionIdentity
  verifierVariantIds?: never
  budgetLedger: FinalArmBudgetLedger
  runnerStartIndex?: 0
  recordResumeReplay?: never
  recordTransportWait?: never
  transportWait?: never
  privateEnvironment?: never
  backend: "native"
  runner: FinalArmRunner
  verifier: LocalNativeCyclePlan["verifier"]
}>

export type AnyArmVerifierPreflightInput<A extends string = string, P extends number = number> =
  | ArmVerifierPreflightInput<A, P>
  | FinalArmVerifierPreflightInput<A, P>

export type ArmVerifierRequestInspection = Readonly<{
  expected: ExternalVerifierOutcome & Readonly<{ verifier_runtime_digest: string }>
  planInput: LocalVerifierPlanInputV2
  overflow: "none" | "answer" | "case"
}>

export type FinalArmVerifierRequestInspection = Readonly<{
  expected: FinalVerifierExpectedV2
  planInput: FinalVerifierPlanInputV2
  overflow: "none" | "answer" | "case"
}>

/**
 * Refuse approved cases that cannot reach their verifier even with an empty answer. This check is
 * pure and must run before any paid runner attempt. The placeholder trace is a valid digest with
 * the same canonical encoded length as the later observed trace digest; every other request field
 * uses the exact case, arm, verifier and run identities that execution will use.
 */
export function assertArmVerifierRequestsAdmissible<A extends string, P extends number>(
  input: ArmVerifierPreflightInput<A, P>,
): void {
  for (const privateCase of input.privateCases) {
    const expected = createArmPendingVerifierOutcome(input, privateCase, PREFLIGHT_TRACE_DIGEST)
    const inspected = inspectArmVerifierRequest(input, privateCase, "", expected)
    if (inspected.overflow !== "none") throw new LocalDockerStageError("VERIFIER_CASE_INPUT_LIMIT")
  }
}

/** Apply the same before-spend empty-answer rule to strict T-only verifier requests. */
export function assertFinalArmVerifierRequestsAdmissible<A extends string, P extends number>(
  input: FinalArmVerifierPreflightInput<A, P>,
): void {
  prepareFinalArmVerifierRequests(input)
}

/** Preflight exact final requests and return one stable ID lookup for the entire arm. */
export function prepareFinalArmVerifierRequests<A extends string, P extends number>(
  input: FinalArmVerifierPreflightInput<A, P>,
): FinalArmExecutionIdentity["attemptId"] {
  assertFinalArmPreflightIdentity(input)
  const attemptId = materializeFinalAttemptIds(input)
  const plannedInput = { ...input, identity: { ...input.identity, attemptId } }
  for (const privateCase of plannedInput.privateCases) {
    const expected = createFinalArmPendingVerifierExpected(
      plannedInput,
      privateCase,
      PREFLIGHT_TRACE_DIGEST,
    )
    const inspected = inspectFinalArmVerifierRequest(plannedInput, privateCase, "", expected)
    if (inspected.overflow !== "none") throw new LocalDockerStageError("VERIFIER_CASE_INPUT_LIMIT")
  }
  return attemptId
}

/** The single request-sizing owner shared by preflight and actual verifier execution. */
export function inspectArmVerifierRequest<A extends string, P extends number>(
  input: ArmVerifierPreflightInput<A, P>,
  privateCase: LocalPrivateCase,
  answer: string,
  expected: ExternalVerifierOutcome,
): ArmVerifierRequestInspection {
  const verifierRuntimeDigest =
    input.backend === "native"
      ? calculateNativeVerifierRuntimeDigest({
          verifierLogicDigest: expected.verifier.verifier_digest,
          executable: input.verifier.executable,
          profileIdentityDigest: input.verifier.profile_identity_digest,
          argv: input.verifier.argv,
        })
      : calculateVerifierRuntimeDigest({
          verifierLogicDigest: expected.verifier.verifier_digest,
          imageRepoDigest:
            requiredCaseImage(input.caseImages, privateCase.case_id)?.verifier_image_repo_digest ??
            input.verifier.image_repo_digest,
          executable: input.verifier.executable,
          argv: input.verifier.argv,
        })
  const verifierExpected = { ...expected, verifier_runtime_digest: verifierRuntimeDigest }
  const planInput: LocalVerifierPlanInputV2 = {
    argv: input.verifier.argv,
    expected: verifierExpected,
    verifierOutcome: privateCase.outcome,
    observation: {
      schema: "goppi.runner_verification_observation.v1",
      case_id: expected.case_id,
      run_id: expected.run_id,
      variant_id: expected.variant_id,
      instruction: privateCase.instruction,
      assistant_output: answer,
      trace_digest: expected.trace_digest,
    },
    material: { instruction: privateCase.instruction, verifierBody: privateCase.verifier_body },
  }
  return {
    expected: verifierExpected,
    planInput,
    overflow: localVerifierInputOverflow(planInput, input.verifierVariantIds),
  }
}

/** The strict final request-sizing and canonical-inspection owner used before and after a run. */
export function inspectFinalArmVerifierRequest<A extends string, P extends number>(
  input: FinalArmVerifierPreflightInput<A, P>,
  privateCase: LocalPrivateCase,
  answer: string,
  expected: FinalVerifierExpectedV2,
): FinalArmVerifierRequestInspection {
  const contextCase = requiredFinalCase(input.finalMaterial.context, privateCase.case_id)
  const boundExpected = createFinalArmPendingVerifierExpected(
    input,
    privateCase,
    expected.trace_digest,
  )
  if (canonicalJson(expected) !== canonicalJson(boundExpected))
    throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")

  const planInput: FinalVerifierPlanInputV2 = {
    argv: input.verifier.argv,
    expected,
    verifierOutcome: "binary",
    observation: {
      schema: "goppi.runner_verification_observation.v1",
      case_id: expected.case_id,
      run_id: expected.run_id,
      variant_id: expected.variant_id,
      instruction: privateCase.instruction,
      assistant_output: answer,
      trace_digest: expected.trace_digest,
    },
    material: { instruction: privateCase.instruction, verifierBody: privateCase.verifier_body },
  }
  const verifierVariantIds = input.finalMaterial.context.versions.map(
    (version) => version.version_id,
  )
  const overflow = finalVerifierInputOverflow(planInput, verifierVariantIds)
  if (overflow === "none") {
    const plan = createFinalVerifierExecutionPlanV2(planInput)
    const inspectedRequest = inspectFinalVerifierRequestV2(plan.stdinContent)
    if (
      inspectedRequest.task_instruction_digest !== contextCase.task_instruction_digest ||
      inspectedRequest.material_instruction_digest !== contextCase.task_instruction_digest
    )
      throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
  }
  return { expected, planInput, overflow }
}

export function createArmPendingVerifierOutcome<A extends string, P extends number>(
  input: Pick<ArmVerifierPreflightInput<A, P>, "approved" | "arm" | "identity">,
  privateCase: LocalPrivateCase,
  traceDigest: string,
): ExternalVerifierOutcome {
  const harness = input.identity.harness
  return {
    schema: "goppi.verifier_outcome.v1",
    case_id: privateCase.case_id,
    run_id: input.identity.evidenceRunId,
    variant_id: input.arm,
    split: input.identity.logicalStage,
    agent: { version: harness.harnessVersion, manifest: harness.manifest },
    config_hash: input.identity.projectConfigDigest,
    verifier: {
      verifier_id: requiredEvalCase(input, privateCase.case_id).verifier.verifier_id,
      verifier_digest: privateCase.verifier_digest,
    },
    trace_digest: traceDigest,
    evalset_digest: input.approved.evalset.content_digest,
    split_policy_digest: input.approved.partition.split_policy_digest,
    assignment_digest: input.approved.partition.assignment_digest,
    outcome: { kind: "unknown", reason: "pending external verification" },
  }
}

/** Construct the pending identity for one final case without development evalset fields. */
export function createFinalArmPendingVerifierExpected<A extends string, P extends number>(
  input: Pick<
    FinalArmVerifierPreflightInput<A, P>,
    "finalMaterial" | "arm" | "identity" | "verifier"
  >,
  privateCase: LocalPrivateCase,
  traceDigest: string,
): FinalVerifierExpectedV2 {
  const context = FinalVerifierBindingContextSchema.parse(input.finalMaterial.context)
  const contextCase = requiredFinalCase(context, privateCase.case_id)
  const version = context.versions.find((candidate) => candidate.version_id === input.arm)
  if (version === undefined) throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
  const runId = deriveFinalVerifierArmRunId(context.source_context_digest, version.version_id)
  const verifierRuntimeDigest = calculateNativeVerifierRuntimeDigest({
    verifierLogicDigest: contextCase.verifier_digest,
    executable: input.verifier.executable,
    profileIdentityDigest: input.verifier.profile_identity_digest,
    argv: input.verifier.argv,
  })
  if (
    privateCase.outcome !== "binary" ||
    privateCase.verifier_digest !== contextCase.verifier_digest ||
    calculateLocalVerifierInstructionDigest(privateCase.instruction) !==
      contextCase.task_instruction_digest ||
    verifierRuntimeDigest !== contextCase.verifier_runtime_digest ||
    input.identity.evidenceRunId !== runId ||
    input.identity.logicalStage !== "sealed_test" ||
    input.identity.projectConfigDigest !== context.project_config_digest ||
    input.identity.harness.harnessVersion !== version.harness_version ||
    calculateHarnessManifestDigest(input.identity.harness.manifest) !== version.harness_version
  )
    throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")

  return {
    schema: "goppi.final_verifier_outcome.v1",
    data_role: "final",
    context_digest: context.source_context_digest,
    case_id: privateCase.case_id,
    run_id: runId,
    variant_id: version.version_id,
    split: "sealed_test",
    config_hash: context.project_config_digest,
    version_config_digest: version.config_digest,
    harness_version: version.harness_version,
    snapshot_digest: version.snapshot_digest,
    trace_digest: traceDigest,
    verifier: {
      verifier_id: contextCase.verifier_id,
      verifier_digest: contextCase.verifier_digest,
    },
    verifier_runtime_digest: contextCase.verifier_runtime_digest,
  }
}

function assertFinalArmPreflightIdentity<A extends string, P extends number>(
  input: FinalArmVerifierPreflightInput<A, P>,
): void {
  const ledger = input.budgetLedger
  if (
    input.runner.profile !== "deterministic_node_conformance" ||
    (input.runnerStartIndex !== undefined && input.runnerStartIndex !== 0) ||
    input.verifierVariantIds !== undefined ||
    input.recordResumeReplay !== undefined ||
    input.recordTransportWait !== undefined ||
    input.transportWait !== undefined ||
    input.privateEnvironment !== undefined ||
    ledger.recordedAttempts !== undefined ||
    !Number.isSafeInteger(ledger.attempts) ||
    ledger.attempts < 0 ||
    ledger.attempts !== ledger.attemptIds.size ||
    ledger.piReportedCostUsd !== 0 ||
    ledger.usageKnownAttemptIds.size !== 0 ||
    ledger.costUnknown ||
    (ledger.assumedCostUsd ?? 0) !== 0 ||
    ledger.pendingTransportOutage !== undefined ||
    ledger.consecutiveTransportFailures !== 0 ||
    ledger.transportFailures !== 0 ||
    ledger.transportWaitedSeconds !== 0
  )
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  const context = FinalVerifierBindingContextSchema.parse(input.finalMaterial.context)
  const version = context.versions.find((candidate) => candidate.version_id === input.arm)
  if (
    version === undefined ||
    input.identity.harness.harnessVersion !== version.harness_version ||
    calculateHarnessManifestDigest(input.identity.harness.manifest) !== version.harness_version
  )
    throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
}

function materializeFinalAttemptIds<A extends string, P extends number>(
  input: FinalArmVerifierPreflightInput<A, P>,
): FinalArmExecutionIdentity["attemptId"] {
  const plannedAttemptIds = new Set<string>()
  const byCase = new Map<string, Readonly<{ runner: string; verifier: string }>>()
  for (const privateCase of input.privateCases) {
    const ids = {
      runner: input.identity.attemptId(privateCase.case_id, "runner"),
      verifier: input.identity.attemptId(privateCase.case_id, "verifier"),
    }
    for (const operation of ["runner", "verifier"] as const) {
      const attemptId = ids[operation]
      if (
        !NativeAttemptIdSchema.safeParse(attemptId).success ||
        input.budgetLedger.attemptIds.has(attemptId) ||
        plannedAttemptIds.has(attemptId)
      )
        throw new LocalDockerStageError("EXECUTION_CONFLICT")
      plannedAttemptIds.add(attemptId)
    }
    byCase.set(privateCase.case_id, ids)
  }
  return (caseId, operation) => {
    const ids = byCase.get(caseId)
    if (ids === undefined) throw new LocalDockerStageError("EXECUTION_CONFLICT")
    return ids[operation]
  }
}

function requiredEvalCase(
  input: Pick<ArmVerifierPreflightInput, "approved">,
  caseId: string,
): EvalCase {
  const evalCase = input.approved.evalset.cases.find((candidate) => candidate.case_id === caseId)
  if (evalCase === undefined) throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
  return evalCase
}

function requiredFinalCase(context: FinalVerifierBindingContext, caseId: string) {
  const contextCase = context.cases.find((candidate) => candidate.case_id === caseId)
  if (contextCase === undefined) throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
  return contextCase
}
