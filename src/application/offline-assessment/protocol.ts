import { createHash } from "node:crypto"

import { z } from "zod"

import type { ReviewedCaseInventory } from "../../case-inventory/contracts.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { ProjectDataIdentity } from "../../project/project-identity-contracts.js"
import { calculateHarnessFileDigest } from "../../proposals/digests.js"
import type { AnyLocalNativeExecutor } from "../../runtime/native-contracts.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  NativeProcessRequestV2Schema,
} from "../../runtime/native-contracts.js"
import {
  classifyNativeInvocationStart,
  type NativeInvocationStart,
} from "../../runtime/native-executor.js"
import { inspectNativeExecutable } from "../../runtime/native-material.js"
import {
  ASSESSMENT_VERIFIER_STDIN_LIMIT_BYTES,
  type AssessmentVerifierParsedResult,
  type AssessmentVerifierResponse,
  createAssessmentVerifierRequest,
  encodeAssessmentVerifierRequest,
  parseAssessmentVerifierResponse,
} from "../../verifier/assessment-protocol.js"
import { manifestForFiles } from "../live-execution/harness-snapshot.js"
import { buildNativeSnapshotMaterial } from "../live-execution/native-snapshot-material.js"
import { materializeNativeWorkspaceCacheV2 } from "../live-execution/native-workspace-cache.js"
import {
  captureNativeWorkspaceGraphV2,
  readNativeWorkspaceGraphV2,
} from "../live-execution/native-workspace-graph.js"
import type { OfflineAssessmentDisposition, OfflineAssessmentReasonCode } from "./contracts.js"
import { OFFLINE_ASSESSMENT_LIMITS, OfflineAssessmentReasonCodeSchema } from "./contracts.js"
import { OfflineAssessmentError } from "./errors.js"
import type {
  ReviewedNeutralVerifierReference,
  ReviewedOperatorAnswerSetSpec,
} from "./reviewed-contracts.js"

const SNAPSHOT_VERIFIER_PATH = "harness/tools/verifier.cjs"
const CACHE_VERIFIER_PATH = "tools/verifier.cjs"

export const OperatorSubmissionVerificationObservationSchema = z
  .object({
    schema: z.literal("goppi.operator_submission_verification_observation.v1"),
    assessment_id: z.string().min(1),
    slot_kind: z.enum(["control", "subject"]),
    slot_id: z.string().min(1),
    case_id: z.string().min(1),
    disposition: z.enum([
      "verifier_binary_true",
      "verifier_binary_false",
      "verifier_unknown",
      "verifier_indeterminate",
      "operational_failure",
    ]),
    reason_code: OfflineAssessmentReasonCodeSchema,
    receipt_digest: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/u)
      .nullable(),
  })
  .strict()
  .readonly()
export type OperatorSubmissionVerificationObservation = z.infer<
  typeof OperatorSubmissionVerificationObservationSchema
>

export type OfflineVerifierAttemptOutcome = Readonly<{
  observation: OperatorSubmissionVerificationObservation
  verifier_process_start: NativeInvocationStart
}>

export type PreparedOfflineVerifier = Awaited<ReturnType<typeof prepareOfflineVerifier>>

export async function prepareOfflineVerifier(input: {
  projectRoot: string
  dataIdentity: ProjectDataIdentity
  source: string
  sourceDigest: string
}) {
  if (
    input.source.length === 0 ||
    !input.source.isWellFormed() ||
    input.source.includes("\0") ||
    Buffer.byteLength(input.source, "utf8") > OFFLINE_ASSESSMENT_LIMITS.maxVerifierSourceBytes ||
    rawSha256(input.source) !== input.sourceDigest
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_INPUT_INVALID")
  const file = {
    path: SNAPSHOT_VERIFIER_PATH,
    component: "tool_implementations" as const,
    content: input.source,
    digest: calculateHarnessFileDigest(input.source),
    bytes: Buffer.byteLength(input.source, "utf8"),
  }
  const manifest = manifestForFiles([file])
  const material = buildNativeSnapshotMaterial({
    sourceFiles: [file],
    manifest,
    generatedControls: [],
  })
  const captured = await captureNativeWorkspaceGraphV2({
    projectRoot: input.projectRoot,
    dataIdentity: input.dataIdentity,
    material,
  })
  const closure = await readNativeWorkspaceGraphV2({
    projectRoot: input.projectRoot,
    graphDigest: captured.graph.graph_digest,
    bindingDigest: captured.binding.content_digest,
    expectedDataIdentityDigest: input.dataIdentity.content_digest,
  })
  const cache = await materializeNativeWorkspaceCacheV2({
    projectRoot: input.projectRoot,
    graph: closure.graph,
    binding: closure.binding,
    blobs: closure.blobs,
  })
  const inspectedExecutable = await inspectNativeExecutable(process.execPath)
  const executableDigest = inspectedExecutable.contentDigest
  const executable = { path: process.execPath, content_digest: executableDigest }
  const profileIdentityDigest = calculateLengthPrefixedSha256([
    "goppi:offline-assessment-verifier-profile:v1",
    input.sourceDigest,
    executableDigest,
    cache.bind.source_digest,
  ])
  const relativeVerifierPath = `../../../cache/workspaces-v2/${cache.bind.source_digest.slice(7)}/${CACHE_VERIFIER_PATH}`
  if (
    relativeVerifierPath !==
    `../../../cache/workspaces-v2/${material.source_digest.slice(7)}/${CACHE_VERIFIER_PATH}`
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  return Object.freeze({
    sourceDigest: input.sourceDigest,
    harnessVersion: material.harness_version,
    manifest: material.manifest,
    bind: cache.bind,
    graphDigest: captured.graph.graph_digest,
    bindingDigest: captured.binding.content_digest,
    dataIdentityDigest: input.dataIdentity.content_digest,
    executable,
    profileIdentityDigest,
    argv: Object.freeze([relativeVerifierPath]),
  })
}

export type PlannedReviewedOfflineAttempt = ReturnType<typeof planReviewedOfflineVerifierAttempt>

export function planReviewedOfflineVerifierAttempt(input: {
  spec: ReviewedOperatorAnswerSetSpec
  ordinal: number
  slotKind: "control" | "subject"
  slotId: string
  submissionFingerprint: string
  assistantOutput: string
  reviewedInventory: ReviewedCaseInventory
  verifier: PreparedOfflineVerifier
}) {
  const privateCase = reviewedPrivateCase(input)
  const runtimeDigest = calculateReviewedVerifierRuntimeDigest({
    reference: input.spec.verifier,
    verifier: input.verifier,
  })
  const verifierRequest = createAssessmentVerifierRequest({
    schema: "goppi.assessment_verifier_request.v1",
    assessment_id: input.spec.assessment_id,
    case_id: privateCase.case_id,
    slot_kind: input.slotKind,
    slot_id: input.slotId,
    input_binding_digest: input.spec.input_binding_digest,
    case_source: input.spec.case_source,
    submission_fingerprint: input.submissionFingerprint,
    verifier: {
      verifier_id: input.spec.verifier.verifier_id,
      verifier_identity_digest: input.spec.verifier.verifier_identity_digest,
      source_digest: input.spec.verifier.source_digest,
      profile_identity_digest: input.spec.verifier.profile_identity_digest,
      runtime_digest: runtimeDigest,
    },
    task: { assistant_output: input.assistantOutput },
    material: {
      instruction: privateCase.instruction,
      private_material: privateCase.private_material,
    },
  })
  const attemptId = calculateLengthPrefixedSha256([
    "goppi:reviewed-answer-assessment-attempt:v1",
    input.spec.input_binding_digest,
    String(input.ordinal),
    verifierRequest.request_digest,
  ]).slice(7)
  const request: AnyNativeProcessRequest = NativeProcessRequestV2Schema.parse({
    schema: "goppi.native_process_request.v2",
    attempt_id: attemptId,
    operation: "verifier",
    profile_identity_digest: input.verifier.profileIdentityDigest,
    executable: input.verifier.executable,
    argv: input.verifier.argv,
    harness_snapshot: input.verifier.bind,
    working_directory_relative: ".",
    stdin: {
      content: encodeAssessmentVerifierRequest(verifierRequest),
      max_bytes: ASSESSMENT_VERIFIER_STDIN_LIMIT_BYTES,
    },
    environment: {},
    private_environment_names: [],
    limits: input.spec.resources,
  })
  return Object.freeze({
    protocol: "json_stdio_assessment_v1" as const,
    ordinal: input.ordinal,
    requestIdentity: verifierRequest,
    request,
    expected: verifierRequest,
    attemptId,
    requestDigest: calculateAnyNativeRequestDigest(request),
    runtimeDigest,
  })
}

export async function executeOfflineVerifierAttempt(input: {
  planned: PlannedReviewedOfflineAttempt
  executor: AnyLocalNativeExecutor
  signal?: AbortSignal
}): Promise<OfflineVerifierAttemptOutcome> {
  const execution = await input.executor.execute(input.planned.request, {
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  const verifierProcessStart = classifyNativeInvocationStart(execution)
  const base = {
    schema: "goppi.operator_submission_verification_observation.v1" as const,
    assessment_id: input.planned.requestIdentity.assessment_id,
    slot_kind: input.planned.requestIdentity.slot_kind,
    slot_id: input.planned.requestIdentity.slot_id,
    case_id: input.planned.requestIdentity.case_id,
  }
  if (execution.kind === "unavailable") {
    if (
      execution.retryable ||
      execution.code === "ATTEMPT_IN_PROGRESS" ||
      execution.code === "STORAGE_FAILED"
    )
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
    if (execution.code === "ATTEMPT_CONFLICT")
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    return attemptOutcome(
      observation(base, "operational_failure", "native_unavailable", null),
      verifierProcessStart,
    )
  }
  const receiptDigest = execution.receipt.content_digest
  if (execution.cleanup === "pending")
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
  if (
    execution.kind !== "observed" ||
    execution.receipt.termination_reason === "outcome_unknown_after_start"
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
  const processResult = execution.process
  if (processResult.kind === "spawn_error")
    return attemptOutcome(
      observation(base, "operational_failure", "verifier_process_failure", receiptDigest),
      verifierProcessStart,
    )
  if (!execution.receipt.output_available)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
  if (processResult.kind === "timeout")
    return attemptOutcome(
      observation(base, "operational_failure", "verifier_timeout", receiptDigest),
      verifierProcessStart,
    )
  if (processResult.kind === "output_limit")
    return attemptOutcome(
      observation(base, "operational_failure", "verifier_output_limit", receiptDigest),
      verifierProcessStart,
    )
  if (processResult.kind !== "completed")
    return attemptOutcome(
      observation(base, "operational_failure", "verifier_process_failure", receiptDigest),
      verifierProcessStart,
    )
  if (processResult.exitCode !== 0 || execution.receipt.termination_reason !== "completed")
    return attemptOutcome(
      observation(base, "operational_failure", "verifier_exit_error", receiptDigest),
      verifierProcessStart,
    )
  const parsed = parseOfflineVerifierResponse(processResult.stdout, input.planned)
  if (!("outcome" in parsed))
    return attemptOutcome(
      observation(
        base,
        "operational_failure",
        parsed.status === "verifier_identity_mismatch"
          ? "verifier_identity_mismatch"
          : "verifier_protocol_error",
        receiptDigest,
      ),
      verifierProcessStart,
    )
  switch (parsed.outcome.kind) {
    case "binary":
      return attemptOutcome(
        observation(
          base,
          parsed.outcome.value ? "verifier_binary_true" : "verifier_binary_false",
          parsed.outcome.value ? "binary_true" : "binary_false",
          receiptDigest,
        ),
        verifierProcessStart,
      )
    case "unknown":
      return attemptOutcome(
        observation(base, "verifier_unknown", "verifier_unknown", receiptDigest),
        verifierProcessStart,
      )
    case "indeterminate":
      return attemptOutcome(
        observation(base, "verifier_indeterminate", "verifier_indeterminate", receiptDigest),
        verifierProcessStart,
      )
    default:
      return assertNever(parsed.outcome)
  }
}

type ParsedOfflineVerifierResponse =
  | Readonly<{ outcome: AssessmentVerifierResponse["outcome"] }>
  | Extract<AssessmentVerifierParsedResult, { status: string }>

function parseOfflineVerifierResponse(
  stdout: string,
  planned: PlannedReviewedOfflineAttempt,
): ParsedOfflineVerifierResponse {
  const parsed = parseAssessmentVerifierResponse(stdout, planned.expected)
  return "outcome" in parsed ? { outcome: parsed.outcome } : parsed
}

function reviewedPrivateCase(input: {
  spec: ReviewedOperatorAnswerSetSpec
  slotKind: "control" | "subject"
  slotId: string
  assistantOutput: string
  reviewedInventory: ReviewedCaseInventory
}) {
  const { private_closure: privateClosure, inventory, review } = input.reviewedInventory
  const privateCase = privateClosure.cases[0]
  const { case_source: caseSource, verifier: reference } = input.spec
  if (
    privateClosure.cases.length !== 1 ||
    privateCase === undefined ||
    inventory.cases.length !== 1 ||
    privateClosure.verifier.outcome !== "binary" ||
    caseSource.inventory_id !== inventory.inventory_id ||
    caseSource.inventory_digest !== inventory.content_digest ||
    caseSource.private_closure_tag !== inventory.private_closure_tag ||
    caseSource.review_receipt_tag !== review.authentication_tag ||
    input.spec.subject.case_id !== privateCase.case_id ||
    input.spec.control_ids[0] !== privateCase.controls[0].control_id ||
    input.spec.control_ids[1] !== privateCase.controls[1].control_id ||
    reference.verifier_id !== privateClosure.verifier.verifier_id ||
    reference.verifier_identity_digest !== privateCase.verifier_identity_digest ||
    reference.source_digest !== privateClosure.verifier.source_digest ||
    reference.profile_identity_digest !== privateClosure.verifier.profile_identity_digest ||
    reference.protocol !== privateClosure.verifier.protocol
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  if (input.slotKind === "subject") {
    if (input.slotId !== privateCase.case_id)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  } else {
    const control = privateCase.controls.find(
      ({ control_id: controlId }) => controlId === input.slotId,
    )
    if (control === undefined || control.assistant_output !== input.assistantOutput)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  }
  return privateCase
}

function calculateReviewedVerifierRuntimeDigest(input: {
  reference: ReviewedNeutralVerifierReference
  verifier: PreparedOfflineVerifier
}): string {
  return calculateLengthPrefixedSha256([
    "goppi:native-assessment-verifier-runtime-digest:v1",
    input.reference.protocol,
    input.reference.verifier_identity_digest,
    input.reference.source_digest,
    input.reference.profile_identity_digest,
    input.verifier.executable.content_digest,
    input.verifier.profileIdentityDigest,
    input.verifier.executable.path,
    canonicalJson(input.verifier.argv),
  ])
}

function attemptOutcome(
  observation: OperatorSubmissionVerificationObservation,
  verifierProcessStart: NativeInvocationStart,
): OfflineVerifierAttemptOutcome {
  return Object.freeze({ observation, verifier_process_start: verifierProcessStart })
}

function observation(
  base: {
    schema: "goppi.operator_submission_verification_observation.v1"
    assessment_id: string
    slot_kind: "control" | "subject"
    slot_id: string
    case_id: string
  },
  disposition: OfflineAssessmentDisposition,
  reasonCode: OfflineAssessmentReasonCode,
  receiptDigest: string | null,
) {
  return OperatorSubmissionVerificationObservationSchema.parse({
    ...base,
    disposition,
    reason_code: reasonCode,
    receipt_digest: receiptDigest,
  })
}

export function offlineVerifierRuntimeSetDigest(
  attempts: readonly PlannedReviewedOfflineAttempt[],
): string {
  return calculateLengthPrefixedSha256([
    "goppi:offline-assessment-verifier-runtime-set:v1",
    ...attempts.map(({ runtimeDigest }) => runtimeDigest),
  ])
}

function rawSha256(input: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(input).digest("hex")}`
}

function assertNever(value: never): never {
  throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID", {
    cause: new TypeError(String(value)),
  })
}
