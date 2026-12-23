import { createHash, createHmac, randomUUID } from "node:crypto"
import { hostname } from "node:os"
import { z } from "zod"
import { assertSingleCaseBinaryInventoryCapability } from "../../case-inventory/authoring.js"
import { CaseInventoryError, type ReviewedCaseInventory } from "../../case-inventory/contracts.js"
import { createCaseInventoryStore } from "../../case-inventory/storage.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
} from "../../project/artifacts.js"
import {
  assertNativeAutomationAllowed,
  NativeAutomationPolicyError,
} from "../../project/automation-policy.js"
import { ProjectError } from "../../project/errors.js"
import { readProjectDataIdentity } from "../../project/project-identity-store.js"
import { assertNativeRunPlaces } from "../../runtime/native-cache.js"
import {
  createLocalNativeExecutor,
  type NativeInvocationStart,
} from "../../runtime/native-executor.js"
import { NativeRunDirectoryError } from "../../runtime/native-run-directory.js"
import { VerifierV2Error } from "../../verifier/docker-protocol.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import { validateAnyNativeHarnessSnapshot } from "../live-execution/native-snapshot-validation.js"
import { LocalAaError } from "../local-aa/errors.js"
import type {
  OfflineAssessmentInvocation,
  OfflineAssessmentOperationOutcome,
} from "./command-output.js"
import {
  calculateOperatorAnswerComparisonDigest,
  compareOperatorAnswerAssessments,
  type OperatorAnswerComparisonResult,
  OperatorAnswerComparisonResultSchema,
} from "./comparison.js"
import {
  createOfflineAssessmentPublicView,
  OFFLINE_ASSESSMENT_LIMITS,
  type OfflineAssessmentCaseCounts,
  type OfflineAssessmentControlCounts,
  type OfflineAssessmentIntent,
  type OfflineAssessmentPublicCase,
  type OfflineAssessmentPublicView,
  type OfflineAssessmentStoredRow,
  type OfflineAssessmentTerminalStatus,
  sealOfflineAssessmentCompletion,
  sealOfflineAssessmentLease,
  sealOfflineAssessmentRelease,
  sealOfflineAssessmentRow,
} from "./contracts.js"
import { OfflineAssessmentError, rethrowStoredAssessmentReadFailure } from "./errors.js"
import type { OperatorAnswerExchangeSnapshot } from "./exchange-profile.js"
import {
  executeOfflineVerifierAttempt,
  offlineVerifierRuntimeSetDigest,
  type PlannedReviewedOfflineAttempt,
  planReviewedOfflineVerifierAttempt,
  prepareOfflineVerifier,
} from "./protocol.js"
import type { ReviewedOfflineAssessmentOperationOutcome } from "./reviewed-command-output.js"
import {
  calculateReviewedOperatorAnswerSetSpecDigest,
  createReviewedOfflineAssessmentPublicView,
  type ReviewedOfflineAssessmentIntent,
  type ReviewedOfflineAssessmentPublicView,
  type ReviewedOperatorAnswerSetSpec,
  readAssessmentPrivateCapture,
  sealReviewedOfflineAssessmentIntent,
  sealReviewedOfflineAssessmentResult,
} from "./reviewed-contracts.js"
import {
  REVIEWED_ANSWER_SOURCE_COMMITMENT_PROFILE,
  type ReviewedAnswerExchangeSnapshot,
  ReviewedAnswerExchangeSnapshotSchema,
  reviewedAnswerSourceCommitment,
} from "./reviewed-exchange-profile.js"
import { loadReviewedAssessmentReviewPacket } from "./reviewed-preparation.js"
import {
  type AnyOfflineAssessmentIntent,
  type AnyOfflineAssessmentStoredResult,
  createOfflineAssessmentStore,
  type OfflineAssessmentStore,
  probeOfflineAssessmentArtifacts,
} from "./store.js"

export type OfflineAssessmentTestHooks = Readonly<{
  pid?: number
  hostname?: string
  instanceId?: string
  afterIntent?: () => void | Promise<void>
  beforeAdmission?: () => void | Promise<void>
  afterLease?: () => void | Promise<void>
  beforeVerifierDispatch?: (ordinal: number) => void | Promise<void>
  beforeRow?: (ordinal: number) => void | Promise<void>
  afterRow?: (ordinal: number) => void | Promise<void>
  beforeResult?: () => void | Promise<void>
  afterResult?: () => void | Promise<void>
  afterRelease?: () => void | Promise<void>
}>

type AnyLoaded = Readonly<{ slots: readonly PlannedSlot[] }>
type PlannedSlot = Readonly<{
  ordinal: number
  slotKind: "control" | "subject"
  slotId: string
  caseId: string
  fingerprint: string
  expectedBinary: boolean | null
  attempt: PlannedReviewedOfflineAttempt
}>

export async function assessReviewedOperatorAnswerSet(input: {
  projectRoot: string
  assessmentId: string
  signal?: AbortSignal
  createExecutor?: typeof createLocalNativeExecutor
  testHooks?: OfflineAssessmentTestHooks
}): Promise<ReviewedOfflineAssessmentOperationOutcome> {
  try {
    return await assessReviewed(input)
  } catch (cause) {
    throw mapFailure(cause)
  }
}

export async function inspectReviewedOperatorAnswerAssessment(input: {
  projectRoot: string
  assessmentId: string
}): Promise<ReviewedOfflineAssessmentOperationOutcome> {
  try {
    const { store, intent } = await loadAuthenticatedReviewedAssessment(input)
    return reviewedOperationOutcome(
      await inspectStored(store, intent, "inspect_assessment"),
      "read_only_inspection",
      emptyProcessStarts(),
    )
  } catch (cause) {
    throw mapFailure(cause)
  }
}

export async function inspectOperatorAnswerAssessment(input: {
  projectRoot: string
  assessmentId: string
}): Promise<OfflineAssessmentOperationOutcome> {
  try {
    const { store, intent } = await loadAuthenticatedStoredAssessment(input)
    return operationOutcome(
      await inspectStored(store, intent, "inspect_assessment"),
      "read_only_inspection",
      emptyProcessStarts(),
    )
  } catch (cause) {
    throw mapFailure(cause)
  }
}

export async function inspectStoredOperatorAnswerAssessment(input: {
  projectRoot: string
  assessmentId: string
}): Promise<
  | Readonly<{ kind: "historical"; outcome: OfflineAssessmentOperationOutcome }>
  | Readonly<{ kind: "reviewed"; outcome: ReviewedOfflineAssessmentOperationOutcome }>
> {
  try {
    const { store, intent } = await loadAuthenticatedStoredEvidence(input, {
      classifyPrepared: true,
    })
    if (intent.schema === "goppi.reviewed_answer_assessment_intent.v1")
      return {
        kind: "reviewed",
        outcome: reviewedOperationOutcome(
          await inspectStored(store, intent, "inspect_assessment"),
          "read_only_inspection",
          emptyProcessStarts(),
        ),
      }
    return {
      kind: "historical",
      outcome: operationOutcome(
        await inspectStored(store, intent, "inspect_assessment"),
        "read_only_inspection",
        emptyProcessStarts(),
      ),
    }
  } catch (cause) {
    throw mapFailure(cause)
  }
}

export async function loadAuthenticatedOperatorAnswerExchangeSnapshot(input: {
  projectRoot: string
  assessmentId: string
}): Promise<OperatorAnswerExchangeSnapshot> {
  try {
    const { store, intent } = await loadAuthenticatedStoredEvidence(input)
    if (intent.schema === "goppi.reviewed_answer_assessment_intent.v1") {
      await inspectStored(store, intent, "inspect_assessment")
      throw new OfflineAssessmentError("ASSESSMENT_EXPORT_UNSUPPORTED")
    }
    const publicView = await completedView(store, intent, "assess_answers")
    if (publicView === undefined)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
    return Object.freeze({
      public_view: publicView,
      approved_draft_digest: intent.approved.draft_digest,
      approved_subject_ids: Object.freeze(
        intent.slots
          .filter(({ slot_kind: kind }) => kind === "subject")
          .map(({ case_id: caseId }) => caseId),
      ),
    })
  } catch (cause) {
    throw mapFailure(cause)
  }
}

export async function loadAuthenticatedReviewedAnswerExchangeSnapshot(input: {
  projectRoot: string
  assessmentId: string
  sourceSalt: Uint8Array
}): Promise<ReviewedAnswerExchangeSnapshot> {
  try {
    const loaded = await loadAuthenticatedStoredEvidence(input, { classifyPrepared: true })
    if (loaded.intent.schema !== "goppi.reviewed_answer_assessment_intent.v1") {
      // A verified historical assessment has its own exchange command; only a damaged one is
      // reported as damaged.
      await inspectStored(loaded.store, loaded.intent, "inspect_assessment")
      throw new OfflineAssessmentError("ASSESSMENT_EXPORT_UNSUPPORTED")
    }
    if (loaded.reviewedInputs === undefined)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    const publicView = await completedView(loaded.store, loaded.intent, "assess_answers")
    if (
      publicView === undefined ||
      publicView.view_state !== "terminal" ||
      publicView.terminal_status === null
    )
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
    const publicCase = publicView.cases[0]
    const { binding, capture, inventory } = loaded.reviewedInputs
    // The four case-review scopes belong to the authenticated case inventory review, whether this
    // answer's declaration repeated them or reused that review for another answer.
    const caseScope = inventory.review.review_scope
    if (
      publicCase === undefined ||
      inventory.review.decision !== "approved" ||
      !caseScope.instructions_and_private_material_reviewed ||
      !caseScope.controls_reviewed ||
      !caseScope.verifier_source_reviewed ||
      !caseScope.source_claims_reviewed
    )
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    return ReviewedAnswerExchangeSnapshotSchema.parse({
      assessment_id: publicView.assessment_id,
      terminal_status: publicView.terminal_status,
      source: Object.freeze({
        read_profile: binding.read_profile,
        decode_profile: binding.decode_profile,
        commitment_profile: REVIEWED_ANSWER_SOURCE_COMMITMENT_PROFILE,
        source_commitment: reviewedAnswerSourceCommitment(
          input.sourceSalt,
          Buffer.from(capture.raw_bytes_base64, "base64"),
        ),
      }),
      case: Object.freeze({
        coordinate: Object.freeze({ kind: "case" as const, index: 0 as const }),
        disposition: publicCase.disposition,
        reason_code: publicCase.reason_code,
      }),
      controls: publicView.controls,
      counts: publicView.counts,
      review_declarations: Object.freeze({
        case_inventory_review: "present_locally_authenticated_declaration" as const,
        answer_review_required_scope: "complete_locally_authenticated_declaration" as const,
        subject_answer_seen_before_decision: true as const,
        reviewer_identity_authenticated: false as const,
      }),
      exporter_local_chain_checks: Object.freeze({
        private_capture_to_input_binding: "checked_existing_key" as const,
        reviewed_answer_set_spec_to_intent: "checked_existing_key" as const,
        case_inventory_review: "checked_existing_key" as const,
        rows_result_completion: "checked_existing_key" as const,
        public_projection: "recomputed_and_matched" as const,
      }),
    })
  } catch (cause) {
    throw mapFailure(cause)
  }
}

export type AuthenticatedOperatorAnswerComparisonSource = Readonly<{
  assessment_id: string
  source_binding_digests: Readonly<{
    intent_content_digest: string
    public_projection_digest: string
  }>
  producer_claim: OfflineAssessmentIntent["producer_claim"]
  approved: OfflineAssessmentIntent["approved"]
  verifier_identity: Readonly<Omit<OfflineAssessmentIntent["verifier"], "runtime_digest_set">>
  resources: OfflineAssessmentIntent["resources"]
  verifier_controls: readonly Readonly<{ case_id: string; expected_binary: boolean }>[]
  subject_case_ids: readonly string[]
  terminal_status: OfflineAssessmentTerminalStatus
  controls: OfflineAssessmentControlCounts
  counts: OfflineAssessmentCaseCounts
  cases: readonly Readonly<
    Pick<OfflineAssessmentPublicCase, "case_id" | "disposition" | "reason_code">
  >[]
}>

export async function loadAuthenticatedOperatorAnswerComparisonSource(input: {
  projectRoot: string
  assessmentId: string
}): Promise<AuthenticatedOperatorAnswerComparisonSource> {
  try {
    const { store, intent } = await loadAuthenticatedStoredEvidence(input)
    if (intent.schema === "goppi.reviewed_answer_assessment_intent.v1") {
      await inspectStored(store, intent, "inspect_assessment")
      throw new OfflineAssessmentError("ASSESSMENT_COMPARISON_UNSUPPORTED")
    }
    const publicView = await completedView(store, intent, "assess_answers")
    if (publicView === undefined)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
    return legacyComparisonSource(intent, publicView)
  } catch (cause) {
    throw mapFailure(cause)
  }
}

function legacyComparisonSource(
  intent: OfflineAssessmentIntent,
  publicView: OfflineAssessmentPublicView,
): AuthenticatedOperatorAnswerComparisonSource {
  if (publicView.view_state !== "terminal" || publicView.terminal_status === null)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
  const controls = intent.slots.slice(0, 2).map((slot) => {
    if (slot.slot_kind !== "control" || slot.expected_binary === null)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    return Object.freeze({ case_id: slot.case_id, expected_binary: slot.expected_binary })
  })
  const subjects = intent.slots.slice(2).map((slot) => {
    if (slot.slot_kind !== "subject")
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    return slot.case_id
  })
  const { runtime_digest_set: _runtimeDigestSet, ...verifierIdentity } = intent.verifier
  return Object.freeze({
    assessment_id: intent.assessment_id,
    source_binding_digests: Object.freeze({
      intent_content_digest: intent.content_digest,
      public_projection_digest: publicView.public_projection_digest,
    }),
    producer_claim: intent.producer_claim,
    approved: intent.approved,
    verifier_identity: Object.freeze(verifierIdentity),
    resources: intent.resources,
    verifier_controls: Object.freeze(controls),
    subject_case_ids: Object.freeze(subjects),
    terminal_status: publicView.terminal_status,
    controls: publicView.controls,
    counts: publicView.counts,
    cases: Object.freeze(
      publicView.cases.map(({ case_id, disposition, reason_code }) =>
        Object.freeze({ case_id, disposition, reason_code }),
      ),
    ),
  })
}

export async function compareAuthenticatedStoredOperatorAnswerAssessments(input: {
  projectRoot: string
  baselineAssessmentId: string
  candidateAssessmentId: string
}): Promise<OperatorAnswerComparisonResult> {
  try {
    return await compareStoredAssessments(input)
  } catch (cause) {
    throw mapFailure(cause)
  }
}

async function compareStoredAssessments(input: {
  projectRoot: string
  baselineAssessmentId: string
  candidateAssessmentId: string
}): Promise<OperatorAnswerComparisonResult> {
  const [baselineStored, candidateStored] = await Promise.all([
    loadAuthenticatedStoredEvidence({
      projectRoot: input.projectRoot,
      assessmentId: input.baselineAssessmentId,
    }),
    loadAuthenticatedStoredEvidence({
      projectRoot: input.projectRoot,
      assessmentId: input.candidateAssessmentId,
    }),
  ])
  const baselineReviewed =
    baselineStored.intent.schema === "goppi.reviewed_answer_assessment_intent.v1"
  const candidateReviewed =
    candidateStored.intent.schema === "goppi.reviewed_answer_assessment_intent.v1"
  if (baselineReviewed || candidateReviewed) {
    await Promise.all([
      inspectStored(baselineStored.store, baselineStored.intent, "inspect_assessment"),
      inspectStored(candidateStored.store, candidateStored.intent, "inspect_assessment"),
    ])
    throw new OfflineAssessmentError(
      baselineReviewed === candidateReviewed
        ? "ASSESSMENT_COMPARISON_UNSUPPORTED"
        : "ASSESSMENT_COMPARISON_VERSION_MISMATCH",
    )
  }
  const baselineIntent = baselineStored.intent
  const candidateIntent = candidateStored.intent
  if (
    baselineIntent.schema !== "goppi.offline_answer_assessment_intent.v1" ||
    candidateIntent.schema !== "goppi.offline_answer_assessment_intent.v1"
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  const [baselineView, candidateView] = await Promise.all([
    comparisonReadyView({ store: baselineStored.store, intent: baselineIntent }),
    comparisonReadyView({ store: candidateStored.store, intent: candidateIntent }),
  ])
  const baseline = legacyComparisonSource(baselineIntent, baselineView)
  const candidate = legacyComparisonSource(candidateIntent, candidateView)
  const core = compareOperatorAnswerAssessments({ baseline, candidate })
  const payload = Object.freeze({
    ...core,
    comparison_scope: "authenticated_local_descriptive" as const,
    effect_status: "not_measured" as const,
    paired_effect_available: false as const,
    source_local_authentication_checked: true as const,
    producer_execution_authenticated: false as const,
    control_expectations_authenticated: false as const,
    independent_provenance_established: false as const,
    external_generation_conditions_verified: false as const,
    control_answer_byte_equivalence_verified: false as const,
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
  })
  return OperatorAnswerComparisonResultSchema.parse({
    ...payload,
    comparison_digest: calculateOperatorAnswerComparisonDigest(payload),
  })
}

async function comparisonReadyView(input: {
  store: OfflineAssessmentStore
  intent: OfflineAssessmentIntent
}): Promise<OfflineAssessmentPublicView> {
  const stored = await completedView(input.store, input.intent, "assess_answers")
  if (stored === undefined) throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
  return stored
}

async function loadAuthenticatedStoredAssessment(input: {
  projectRoot: string
  assessmentId: string
}): Promise<Readonly<{ store: OfflineAssessmentStore; intent: OfflineAssessmentIntent }>> {
  const loaded = await loadAuthenticatedStoredEvidence(input)
  if (loaded.intent.schema !== "goppi.offline_answer_assessment_intent.v1")
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  return { store: loaded.store, intent: loaded.intent }
}

async function loadAuthenticatedStoredEvidence(
  input: {
    projectRoot: string
    assessmentId: string
  },
  options: Readonly<{ classifyPrepared?: boolean }> = {},
): Promise<
  Readonly<{
    store: OfflineAssessmentStore
    intent: AnyOfflineAssessmentIntent
    reviewedInputs?: Readonly<
      Pick<
        Awaited<ReturnType<typeof loadAuthenticatedReviewedInputs>>,
        "record" | "binding" | "capture" | "inventory"
      >
    >
  }>
> {
  const assessmentId = z.string().parse(input.assessmentId)
  if (!(await probeOfflineAssessmentArtifacts(input.projectRoot, assessmentId)))
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_NOT_FOUND")
  const budget = metadataBudget()
  const key = await loadOfflineAssessmentIntegrityKey(input.projectRoot, {
    create: false,
    maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes,
    budget,
  })
  const store = createOfflineAssessmentStore({
    projectRoot: input.projectRoot,
    assessmentId,
    key,
    budget,
  })
  await store.assertLayout()
  const intent = await store.readAnyIntent()
  if (intent === undefined) {
    if (options.classifyPrepared) {
      await assertNotPendingReviewedAssessment(input, store)
      await loadAuthenticatedReviewedInputs({
        projectRoot: input.projectRoot,
        assessmentId,
        store,
        key,
        budget,
      })
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_READY_NOT_EXECUTED")
    }
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  }
  if (intent.assessment_id !== assessmentId)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  let reviewedInputs:
    | Readonly<
        Pick<
          Awaited<ReturnType<typeof loadAuthenticatedReviewedInputs>>,
          "record" | "binding" | "capture" | "inventory"
        >
      >
    | undefined
  if (intent.schema === "goppi.reviewed_answer_assessment_intent.v1") {
    const authenticatedInputs = await loadAuthenticatedReviewedInputs({
      projectRoot: input.projectRoot,
      assessmentId,
      store,
      key,
      budget,
    })
    const { record, binding, capture, inventory } = authenticatedInputs
    reviewedInputs = Object.freeze({ record, binding, capture, inventory })
    if (
      intent.spec_digest !== calculateReviewedOperatorAnswerSetSpecDigest(record.spec) ||
      intent.input_binding_digest !== record.spec.input_binding_digest ||
      canonicalJson(intent.case_source) !== canonicalJson(record.spec.case_source)
    )
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  }
  return Object.freeze({
    store,
    intent,
    ...(reviewedInputs === undefined ? {} : { reviewedInputs }),
  })
}

async function assertNotPendingReviewedAssessment(
  input: Readonly<{ projectRoot: string; assessmentId: string }>,
  store: OfflineAssessmentStore,
): Promise<void> {
  const reviewedSpec = await store.readReviewedSpec()
  const inputBinding = await store.readInputBinding()
  if (reviewedSpec !== undefined || inputBinding !== undefined) return
  await loadReviewedAssessmentReviewPacket(input)
  throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW")
}

async function loadAuthenticatedReviewedInputs(input: {
  projectRoot: string
  assessmentId: string
  store: OfflineAssessmentStore
  key: Uint8Array
  budget: ReadProjectByteBudget
}) {
  const record = await input.store.readReviewedSpec()
  const binding = await input.store.readInputBinding()
  const capture = await input.store.readPrivateCapture()
  if (record === undefined || binding === undefined || capture === undefined)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  const inventory = await createCaseInventoryStore({
    projectRoot: input.projectRoot,
    key: input.key,
    budget: input.budget,
  }).readReviewedInventory(record.spec.case_source.inventory_id)
  const answer = assertReviewedBindings({
    assessmentId: input.assessmentId,
    record,
    binding,
    capture,
    inventory,
    key: input.key,
  })
  return { record, binding, capture, inventory, answer }
}

async function loadAuthenticatedReviewedAssessment(input: {
  projectRoot: string
  assessmentId: string
}): Promise<Readonly<{ store: OfflineAssessmentStore; intent: ReviewedOfflineAssessmentIntent }>> {
  const loaded = await loadAuthenticatedStoredEvidence(input, { classifyPrepared: true })
  if (loaded.intent.schema !== "goppi.reviewed_answer_assessment_intent.v1")
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  return { store: loaded.store, intent: loaded.intent }
}

async function assessReviewed(input: {
  projectRoot: string
  assessmentId: string
  signal?: AbortSignal
  createExecutor?: typeof createLocalNativeExecutor
  testHooks?: OfflineAssessmentTestHooks
}): Promise<ReviewedOfflineAssessmentOperationOutcome> {
  const assessmentId = z.string().parse(input.assessmentId)
  const budget = metadataBudget()
  const key = await loadOfflineAssessmentIntegrityKey(input.projectRoot, {
    create: false,
    maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes,
    budget,
  })
  const store = createOfflineAssessmentStore({
    projectRoot: input.projectRoot,
    assessmentId,
    key,
    budget,
  })
  await store.assertLayout()
  const existingIntent = await store.readAnyIntent()
  if (
    existingIntent !== undefined &&
    existingIntent.schema !== "goppi.reviewed_answer_assessment_intent.v1"
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_IDENTITY_CONFLICT")
  if (existingIntent === undefined) await assertNotPendingReviewedAssessment(input, store)
  const { record, inventory, answer } = await loadAuthenticatedReviewedInputs({
    projectRoot: input.projectRoot,
    assessmentId,
    store,
    key,
    budget,
  })
  const spec = record.spec
  const specDigest = calculateReviewedOperatorAnswerSetSpecDigest(spec)
  if (existingIntent !== undefined) {
    if (existingIntent.assessment_id !== assessmentId || existingIntent.spec_digest !== specDigest)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_IDENTITY_CONFLICT")
    const replay = await completedView(store, existingIntent, "assess_answers")
    if (replay !== undefined)
      return reviewedOperationOutcome(replay, "completed_replay", emptyProcessStarts())
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
  }

  await assertNativeAutomationAllowed(input.projectRoot)
  const dataIdentity = await readProjectDataIdentity(input.projectRoot)
  if (dataIdentity === undefined)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_INPUT_INVALID")
  const verifierSource = inventory.private_closure.verifier.verifier_body
  const verifier = await prepareOfflineVerifier({
    projectRoot: input.projectRoot,
    dataIdentity,
    source: verifierSource,
    sourceDigest: rawSha256(verifierSource),
  })
  const loaded = loadReviewedSlots({ spec, inventory, answer, verifier, key })
  await input.testHooks?.beforeAdmission?.()
  await assertNativeAutomationAllowed(input.projectRoot)
  await assertNativeRunPlaces(input.projectRoot)
  await store.claimAdmission()
  const intent = sealReviewedOfflineAssessmentIntent(
    {
      schema: "goppi.reviewed_answer_assessment_intent.v1",
      assessment_id: assessmentId,
      spec_digest: specDigest,
      input_binding_digest: spec.input_binding_digest,
      case_source: spec.case_source,
      producer_claim: spec.producer_claim,
      verifier: {
        ...spec.verifier,
        workspace_source_digest: verifier.bind.source_digest,
        graph_digest: verifier.graphDigest,
        materialization_binding_digest: verifier.bindingDigest,
        data_identity_digest: verifier.dataIdentityDigest,
        executable_digest: verifier.executable.content_digest,
        runtime_digest_set: offlineVerifierRuntimeSetDigest(
          loaded.slots.map(({ attempt }) => attempt),
        ),
      },
      resources: spec.resources,
      slots: loaded.slots.map((slot) => ({
        slot_kind: slot.slotKind,
        slot_id: slot.slotId,
        case_id: slot.caseId,
        submission_kind: "answer",
        submission_fingerprint: slot.fingerprint,
        expected_binary: slot.expectedBinary,
        attempt_id: slot.attempt.attemptId,
        request_digest: slot.attempt.requestDigest,
      })),
    },
    key,
  )
  await store.writeReviewedIntent(intent)
  await input.testHooks?.afterIntent?.()
  const lease = sealOfflineAssessmentLease(
    {
      schema: "goppi.offline_answer_assessment_lease.v1",
      assessment_id: assessmentId,
      intent_digest: intent.content_digest,
      owner: {
        pid: input.testHooks?.pid ?? process.pid,
        hostname: input.testHooks?.hostname ?? hostname(),
        instance_id: input.testHooks?.instanceId ?? randomUUID(),
      },
    },
    key,
  )
  try {
    await store.writeLease(lease)
  } catch (cause) {
    if (
      cause instanceof LocalAaError ||
      (cause instanceof ProjectError &&
        (cause.code === "IMMUTABLE_CONFLICT" ||
          cause.code === "AUTHENTICATED_ARTIFACT_INVALID" ||
          cause.code === "INTEGRITY_KEY_INVALID"))
    )
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN")
    throw cause
  }
  await input.testHooks?.afterLease?.()
  const executor = (input.createExecutor ?? createLocalNativeExecutor)({
    projectRoot: input.projectRoot,
    snapshotValidator: validateAnyNativeHarnessSnapshot,
  })
  const execution = await executeSlots({
    projectRoot: input.projectRoot,
    store,
    intent,
    loaded,
    executor,
    key,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
  })
  const publicView = terminalViewFromIntent(intent, execution.rows, "assess_answers")
  const result = sealReviewedOfflineAssessmentResult(
    {
      schema: "goppi.reviewed_answer_assessment_result.v1",
      assessment_id: assessmentId,
      intent_digest: intent.content_digest,
      lease_digest: lease.content_digest,
      row_digests: execution.rows.map(({ content_digest }) => content_digest),
      public_view: publicView,
    },
    key,
  )
  await input.testHooks?.beforeResult?.()
  await store.writeReviewedResult(result)
  await input.testHooks?.afterResult?.()
  const release = sealOfflineAssessmentRelease(
    {
      schema: "goppi.offline_answer_assessment_release.v1",
      assessment_id: assessmentId,
      intent_digest: intent.content_digest,
      lease_digest: lease.content_digest,
      owner_instance_id: lease.owner.instance_id,
      result_digest: result.content_digest,
    },
    key,
  )
  await store.writeRelease(release)
  await input.testHooks?.afterRelease?.()
  await store.writeCompletion(
    sealOfflineAssessmentCompletion(
      {
        schema: "goppi.offline_answer_assessment_completion.v1",
        assessment_id: assessmentId,
        intent_digest: intent.content_digest,
        lease_digest: lease.content_digest,
        result_digest: result.content_digest,
        release_digest: release.content_digest,
        complete: true,
      },
      key,
    ),
  )
  return reviewedOperationOutcome(publicView, "new_assessment", execution.verifierProcessStarts)
}

function assertReviewedBindings(input: {
  assessmentId: string
  record: NonNullable<Awaited<ReturnType<OfflineAssessmentStore["readReviewedSpec"]>>>
  binding: NonNullable<Awaited<ReturnType<OfflineAssessmentStore["readInputBinding"]>>>
  capture: NonNullable<Awaited<ReturnType<OfflineAssessmentStore["readPrivateCapture"]>>>
  inventory: ReviewedCaseInventory
  key: Uint8Array
}): string {
  assertSingleCaseBinaryInventoryCapability(input.inventory)
  const { spec } = input.record
  const privateCase = input.inventory.private_closure.cases[0]
  const publicCase = input.inventory.inventory.cases[0]
  const mapping = input.binding.mappings[0]
  const reviewControl = input.inventory.review.control_references[0]
  const decoded = readAssessmentPrivateCapture(input.capture, input.key)
  if (
    privateCase === undefined ||
    publicCase === undefined ||
    reviewControl === undefined ||
    spec.assessment_id !== input.assessmentId ||
    input.binding.assessment_id !== input.assessmentId ||
    input.capture.assessment_id !== input.assessmentId ||
    spec.input_binding_digest !== input.binding.content_digest ||
    spec.case_source.inventory_id !== input.inventory.inventory.inventory_id ||
    spec.case_source.inventory_digest !== input.inventory.inventory.content_digest ||
    spec.case_source.private_closure_tag !== input.inventory.inventory.private_closure_tag ||
    spec.case_source.review_receipt_tag !== input.inventory.review.authentication_tag ||
    privateCase.case_id !== publicCase.case_id ||
    spec.subject.case_id !== privateCase.case_id ||
    mapping.case_id !== privateCase.case_id ||
    spec.subject.mapping_index !== 0 ||
    spec.subject.decoded_string_identity !== input.capture.decoded_string_identity ||
    mapping.submission.decoded_string_identity !== input.capture.decoded_string_identity ||
    input.binding.source.private_capture_digest !== input.capture.content_digest ||
    input.binding.source.raw_sha256 !== input.capture.raw_sha256 ||
    input.binding.source.source_byte_length !== input.capture.source_byte_length ||
    input.binding.source.decoded_string_identity !== input.capture.decoded_string_identity ||
    input.record.reviewer_id !== input.binding.review.reviewer_id ||
    input.record.reviewed_at !== input.binding.review.reviewed_at ||
    input.record.review_exposure.subject_answer_seen_before_decision !== true ||
    input.inventory.review.inventory_id !== spec.case_source.inventory_id ||
    input.inventory.review.inventory_digest !== spec.case_source.inventory_digest ||
    input.inventory.review.private_closure_tag !== spec.case_source.private_closure_tag ||
    input.inventory.review.case_ids.length !== 1 ||
    input.inventory.review.case_ids[0] !== privateCase.case_id ||
    reviewControl.case_id !== privateCase.case_id ||
    reviewControl.control_ids.length !== 2 ||
    spec.verifier.verifier_id !== input.inventory.private_closure.verifier.verifier_id ||
    spec.verifier.verifier_identity_digest !== privateCase.verifier_identity_digest ||
    spec.verifier.source_digest !== input.inventory.private_closure.verifier.source_digest ||
    spec.verifier.profile_identity_digest !==
      input.inventory.private_closure.verifier.profile_identity_digest ||
    spec.verifier.protocol !== input.inventory.private_closure.verifier.protocol ||
    spec.control_ids[0] !== privateCase.controls[0].control_id ||
    spec.control_ids[1] !== privateCase.controls[1].control_id ||
    reviewControl.control_ids[0] !== privateCase.controls[0].control_id ||
    reviewControl.control_ids[1] !== privateCase.controls[1].control_id ||
    spec.resources.workload_timeout_ms * 3 > OFFLINE_ASSESSMENT_LIMITS.maxEffectiveTimeoutTotalMs
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  return decoded.decoded_string
}

function loadReviewedSlots(input: {
  spec: ReviewedOperatorAnswerSetSpec
  inventory: ReviewedCaseInventory
  answer: string
  verifier: Awaited<ReturnType<typeof prepareOfflineVerifier>>
  key: Uint8Array
}): AnyLoaded {
  const privateCase = input.inventory.private_closure.cases[0]
  if (privateCase === undefined)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  const draft = [
    ...privateCase.controls.map((control, ordinal) => ({
      ordinal,
      slotKind: "control" as const,
      slotId: control.control_id,
      caseId: privateCase.case_id,
      answer: control.assistant_output,
      expectedBinary: control.expected_binary,
    })),
    {
      ordinal: 2,
      slotKind: "subject" as const,
      slotId: privateCase.case_id,
      caseId: privateCase.case_id,
      answer: input.answer,
      expectedBinary: null,
    },
  ]
  const slots = draft.map((slot): PlannedSlot => {
    const fingerprint = submissionFingerprint(
      input.key,
      input.spec.assessment_id,
      slot.slotKind,
      slot.slotId,
      slot.answer,
    )
    const attempt = planReviewedOfflineVerifierAttempt({
      spec: input.spec,
      ordinal: slot.ordinal,
      slotKind: slot.slotKind,
      slotId: slot.slotId,
      submissionFingerprint: fingerprint,
      assistantOutput: slot.answer,
      reviewedInventory: input.inventory,
      verifier: input.verifier,
    })
    return Object.freeze({
      ordinal: slot.ordinal,
      slotKind: slot.slotKind,
      slotId: slot.slotId,
      caseId: slot.caseId,
      fingerprint,
      expectedBinary: slot.expectedBinary,
      attempt,
    })
  })
  return Object.freeze({ slots: Object.freeze(slots) })
}

async function executeSlots(input: {
  projectRoot: string
  store: OfflineAssessmentStore
  intent: AnyOfflineAssessmentIntent
  loaded: AnyLoaded
  executor: ReturnType<typeof createLocalNativeExecutor>
  key: Uint8Array
  signal?: AbortSignal
  testHooks?: OfflineAssessmentTestHooks
}): Promise<
  Readonly<{
    rows: readonly OfflineAssessmentStoredRow[]
    verifierProcessStarts: OfflineAssessmentInvocation["verifier_process_starts"]
  }>
> {
  const rows: OfflineAssessmentStoredRow[] = []
  const processStarts = {
    observed: 0,
    observed_not_started: 0,
    unresolved: 0,
  }
  let controlOperational = false
  let controlMismatch = false
  for (const slot of input.loaded.slots) {
    let row: OfflineAssessmentStoredRow
    if (slot.slotKind === "control") {
      if (controlOperational) {
        row = storedRow(input, slot, "not_started_after_operational_failure")
      } else {
        const executed = await executeRow(input, slot)
        row = executed.row
        processStarts[executed.verifierProcessStart] += 1
        if (row.disposition === "operational_failure") controlOperational = true
        else if (row.matched !== true) controlMismatch = true
      }
    } else if (controlOperational) {
      row = storedRow(input, slot, "not_started_after_operational_failure")
    } else if (controlMismatch) {
      row = storedRow(input, slot, "not_started_after_control_mismatch")
    } else {
      const executed = await executeRow(input, slot)
      row = executed.row
      processStarts[executed.verifierProcessStart] += 1
    }
    await input.testHooks?.beforeRow?.(slot.ordinal)
    await input.store.writeRow(row)
    await input.testHooks?.afterRow?.(slot.ordinal)
    rows.push(row)
  }
  return Object.freeze({
    rows: Object.freeze(rows),
    verifierProcessStarts: processStartCounts(processStarts),
  })
}

async function executeRow(
  input: Parameters<typeof executeSlots>[0],
  slot: PlannedSlot,
): Promise<
  Readonly<{
    row: OfflineAssessmentStoredRow
    verifierProcessStart: NativeInvocationStart
  }>
> {
  await input.testHooks?.beforeVerifierDispatch?.(slot.ordinal)
  await assertNativeAutomationAllowed(input.projectRoot)
  const executed = await executeOfflineVerifierAttempt({
    planned: slot.attempt,
    executor: input.executor,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  const observed = executed.observation
  const actual =
    observed.disposition === "verifier_binary_true"
      ? true
      : observed.disposition === "verifier_binary_false"
        ? false
        : null
  const matched =
    slot.expectedBinary === null || actual === null ? null : slot.expectedBinary === actual
  return Object.freeze({
    row: sealOfflineAssessmentRow(
      {
        schema: "goppi.offline_answer_assessment_row.v1",
        assessment_id: input.intent.assessment_id,
        intent_digest: input.intent.content_digest,
        ordinal: slot.ordinal,
        slot_kind: slot.slotKind,
        slot_id: slot.slotId,
        case_id: slot.caseId,
        disposition: observed.disposition,
        reason_code:
          slot.slotKind === "control" &&
          matched !== true &&
          observed.disposition !== "operational_failure"
            ? "control_outcome_mismatch"
            : observed.reason_code,
        submission_fingerprint: slot.fingerprint,
        expected_binary: slot.expectedBinary,
        matched,
        attempt_id: slot.attempt.attemptId,
        request_digest: slot.attempt.requestDigest,
        receipt_digest: observed.receipt_digest,
      },
      input.key,
    ),
    verifierProcessStart: executed.verifier_process_start,
  })
}

function emptyProcessStarts(): OfflineAssessmentInvocation["verifier_process_starts"] {
  return processStartCounts({ observed: 0, observed_not_started: 0, unresolved: 0 })
}

function processStartCounts(input: {
  observed: number
  observed_not_started: number
  unresolved: number
}): OfflineAssessmentInvocation["verifier_process_starts"] {
  return Object.freeze({
    ...input,
    completeness: input.unresolved === 0 ? "complete" : "incomplete",
  })
}

function operationOutcome(
  assessment: OfflineAssessmentPublicView,
  mode: OfflineAssessmentInvocation["mode"],
  verifierProcessStarts: OfflineAssessmentInvocation["verifier_process_starts"],
): OfflineAssessmentOperationOutcome {
  return Object.freeze({
    assessment,
    invocation: Object.freeze({ mode, verifier_process_starts: verifierProcessStarts }),
  })
}

function reviewedOperationOutcome(
  assessment: ReviewedOfflineAssessmentPublicView,
  mode: ReviewedOfflineAssessmentOperationOutcome["invocation"]["mode"],
  verifierProcessStarts: ReviewedOfflineAssessmentOperationOutcome["invocation"]["verifier_process_starts"],
): ReviewedOfflineAssessmentOperationOutcome {
  return Object.freeze({
    assessment,
    invocation: Object.freeze({ mode, verifier_process_starts: verifierProcessStarts }),
  })
}

function storedRow(
  input: Parameters<typeof executeSlots>[0],
  slot: PlannedSlot,
  reasonCode: "not_started_after_control_mismatch" | "not_started_after_operational_failure",
) {
  return sealOfflineAssessmentRow(
    {
      schema: "goppi.offline_answer_assessment_row.v1",
      assessment_id: input.intent.assessment_id,
      intent_digest: input.intent.content_digest,
      ordinal: slot.ordinal,
      slot_kind: slot.slotKind,
      slot_id: slot.slotId,
      case_id: slot.caseId,
      disposition: "not_started",
      reason_code: reasonCode,
      submission_fingerprint: slot.fingerprint,
      expected_binary: slot.expectedBinary,
      matched: null,
      attempt_id: slot.attempt.attemptId,
      request_digest: slot.attempt.requestDigest,
      receipt_digest: null,
    },
    input.key,
  )
}

async function inspectStored(
  store: OfflineAssessmentStore,
  intent: OfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
): Promise<OfflineAssessmentPublicView>
async function inspectStored(
  store: OfflineAssessmentStore,
  intent: ReviewedOfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
): Promise<ReviewedOfflineAssessmentPublicView>
async function inspectStored(
  store: OfflineAssessmentStore,
  intent: AnyOfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
): Promise<OfflineAssessmentPublicView | ReviewedOfflineAssessmentPublicView>
async function inspectStored(
  store: OfflineAssessmentStore,
  intent: AnyOfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
): Promise<OfflineAssessmentPublicView | ReviewedOfflineAssessmentPublicView> {
  const completed = await completedView(store, intent, action)
  if (completed !== undefined) return completed
  const rows = await readRowPrefix(store, intent)
  return activityView(intent, rows, action)
}

async function completedView(
  store: OfflineAssessmentStore,
  intent: OfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
): Promise<OfflineAssessmentPublicView | undefined>
async function completedView(
  store: OfflineAssessmentStore,
  intent: ReviewedOfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
): Promise<ReviewedOfflineAssessmentPublicView | undefined>
async function completedView(
  store: OfflineAssessmentStore,
  intent: AnyOfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
): Promise<OfflineAssessmentPublicView | ReviewedOfflineAssessmentPublicView | undefined>
async function completedView(
  store: OfflineAssessmentStore,
  intent: AnyOfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
): Promise<OfflineAssessmentPublicView | ReviewedOfflineAssessmentPublicView | undefined> {
  const [completion, result, release, lease] = await Promise.all([
    store.readCompletion(),
    store.readAnyResult(),
    store.readRelease(),
    store.readLease(),
  ])
  validateStoredLifecycle(intent, lease, result, release, completion)
  const resultRows = result === undefined ? undefined : await readRowPrefix(store, intent)
  if (
    result !== undefined &&
    (resultRows === undefined ||
      resultRows.length !== intent.slots.length ||
      canonicalJson(resultRows.map(({ content_digest: digest }) => digest)) !==
        canonicalJson(result.row_digests) ||
      canonicalJson(result.public_view) !==
        canonicalJson(terminalViewFromIntent(intent, resultRows, "assess_answers")))
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  if (completion === undefined) return undefined
  if (result === undefined || release === undefined || lease === undefined)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  if (resultRows === undefined)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  if (action === "assess_answers") return result.public_view
  const { public_projection_digest: _digest, action: _oldAction, ...payload } = result.public_view
  if (intent.schema === "goppi.reviewed_answer_assessment_intent.v1")
    return createReviewedOfflineAssessmentPublicView({
      ...payload,
      action: "show",
      ...reviewedNextGuidance(intent.assessment_id, "show", "terminal"),
    })
  return createOfflineAssessmentPublicView({
    ...payload,
    action,
    ...nextGuidance(intent.assessment_id, action, "terminal"),
  })
}

function validateStoredLifecycle(
  intent: AnyOfflineAssessmentIntent,
  lease: Awaited<ReturnType<OfflineAssessmentStore["readLease"]>>,
  result: AnyOfflineAssessmentStoredResult | undefined,
  release: Awaited<ReturnType<OfflineAssessmentStore["readRelease"]>>,
  completion: Awaited<ReturnType<OfflineAssessmentStore["readCompletion"]>>,
): void {
  if (
    (lease === undefined &&
      (result !== undefined || release !== undefined || completion !== undefined)) ||
    (result === undefined && (release !== undefined || completion !== undefined)) ||
    (release === undefined && completion !== undefined)
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  if (
    (lease !== undefined &&
      (lease.assessment_id !== intent.assessment_id ||
        lease.intent_digest !== intent.content_digest)) ||
    (result !== undefined &&
      (lease === undefined ||
        (intent.schema === "goppi.offline_answer_assessment_intent.v1") !==
          (result.schema === "goppi.offline_answer_assessment_result.v1") ||
        result.assessment_id !== intent.assessment_id ||
        result.intent_digest !== intent.content_digest ||
        result.lease_digest !== lease.content_digest ||
        result.public_view.assessment_id !== intent.assessment_id ||
        canonicalJson(result.public_view.producer_claim) !==
          canonicalJson(intent.producer_claim))) ||
    (release !== undefined &&
      (lease === undefined ||
        result === undefined ||
        release.assessment_id !== intent.assessment_id ||
        release.intent_digest !== intent.content_digest ||
        release.lease_digest !== lease.content_digest ||
        release.owner_instance_id !== lease.owner.instance_id ||
        release.result_digest !== result.content_digest)) ||
    (completion !== undefined &&
      (lease === undefined ||
        result === undefined ||
        release === undefined ||
        completion.assessment_id !== intent.assessment_id ||
        completion.intent_digest !== intent.content_digest ||
        completion.lease_digest !== lease.content_digest ||
        completion.result_digest !== result.content_digest ||
        completion.release_digest !== release.content_digest))
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
}

async function readRowPrefix(
  store: OfflineAssessmentStore,
  intent: AnyOfflineAssessmentIntent,
): Promise<readonly OfflineAssessmentStoredRow[]> {
  const ordinals = await store.listRowOrdinals()
  if (ordinals.some((ordinal, index) => ordinal !== index || ordinal >= intent.slots.length))
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  const rows: OfflineAssessmentStoredRow[] = []
  for (const ordinal of ordinals) {
    const row = await store.readRow(ordinal)
    const slot = intent.slots[ordinal]
    if (
      row === undefined ||
      slot === undefined ||
      row.assessment_id !== intent.assessment_id ||
      row.intent_digest !== intent.content_digest ||
      row.ordinal !== ordinal ||
      row.slot_kind !== slot.slot_kind ||
      row.slot_id !== slot.slot_id ||
      row.case_id !== slot.case_id ||
      row.submission_fingerprint !== slot.submission_fingerprint ||
      row.expected_binary !== slot.expected_binary ||
      row.attempt_id !== slot.attempt_id ||
      row.request_digest !== slot.request_digest
    )
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    rows.push(row)
  }
  return Object.freeze(rows)
}

function terminalViewFromIntent(
  intent: OfflineAssessmentIntent,
  rows: readonly OfflineAssessmentStoredRow[],
  action: "assess_answers" | "inspect_assessment",
): OfflineAssessmentPublicView
function terminalViewFromIntent(
  intent: ReviewedOfflineAssessmentIntent,
  rows: readonly OfflineAssessmentStoredRow[],
  action: "assess_answers" | "inspect_assessment",
): ReviewedOfflineAssessmentPublicView
function terminalViewFromIntent(
  intent: AnyOfflineAssessmentIntent,
  rows: readonly OfflineAssessmentStoredRow[],
  action: "assess_answers" | "inspect_assessment",
): OfflineAssessmentPublicView | ReviewedOfflineAssessmentPublicView
function terminalViewFromIntent(
  intent: AnyOfflineAssessmentIntent,
  rows: readonly OfflineAssessmentStoredRow[],
  action: "assess_answers" | "inspect_assessment",
): OfflineAssessmentPublicView | ReviewedOfflineAssessmentPublicView {
  const subjectRows = rows.filter(({ slot_kind: kind }) => kind === "subject")
  const submissions = intent.slots
    .filter(({ slot_kind: kind }) => kind === "subject")
    .map((slot) => ({ case_id: slot.case_id, kind: slot.submission_kind }))
  if (intent.schema === "goppi.reviewed_answer_assessment_intent.v1")
    return createReviewedOfflineAssessmentPublicView({
      ...reviewedBasePublic(intent, action, "terminal"),
      view_state: "terminal",
      terminal_status: terminalStatusFor(rows),
      controls: controlCounts(rows),
      counts: caseCounts(subjectRows, submissions, "terminal_complete"),
      cases: subjectRows.map(publicCase),
    })
  return createOfflineAssessmentPublicView({
    ...basePublic(intent.assessment_id, intent.producer_claim, action, "terminal"),
    view_state: "terminal",
    terminal_status: terminalStatusFor(rows),
    controls: controlCounts(rows),
    counts: caseCounts(subjectRows, submissions, "terminal_complete"),
    cases: subjectRows.map(publicCase),
  })
}

function activityView(
  intent: AnyOfflineAssessmentIntent,
  rows: readonly OfflineAssessmentStoredRow[],
  action: "assess_answers" | "inspect_assessment",
): OfflineAssessmentPublicView | ReviewedOfflineAssessmentPublicView {
  const subjectRows = rows.filter(({ slot_kind: kind }) => kind === "subject")
  const submissions = intent.slots
    .filter(({ slot_kind: kind }) => kind === "subject")
    .map((slot) => ({ case_id: slot.case_id, kind: slot.submission_kind }))
  if (intent.schema === "goppi.reviewed_answer_assessment_intent.v1")
    return createReviewedOfflineAssessmentPublicView({
      ...reviewedBasePublic(intent, action, "activity_unknown"),
      view_state: "activity_unknown",
      terminal_status: null,
      controls: controlCounts(rows),
      counts: caseCounts(subjectRows, submissions, "authenticated_prefix"),
      cases: [],
    })
  return createOfflineAssessmentPublicView({
    ...basePublic(intent.assessment_id, intent.producer_claim, action, "activity_unknown"),
    view_state: "activity_unknown",
    terminal_status: null,
    controls: controlCounts(rows),
    counts: caseCounts(subjectRows, submissions, "authenticated_prefix"),
    cases: [],
  })
}

function basePublic(
  assessmentId: string,
  producerClaim: OfflineAssessmentIntent["producer_claim"],
  action: "assess_answers" | "inspect_assessment",
  viewState: "terminal" | "activity_unknown",
) {
  return {
    schema: "goppi.offline_answer_assessment.v1" as const,
    action,
    assessment_id: assessmentId,
    producer_claim: producerClaim,
    submission_source: "operator_submitted" as const,
    producer_execution_authenticated: false as const,
    runner_started_by_goppi: false as const,
    goppi_model_or_provider_port_called: false as const,
    credential_resolver_called: false as const,
    grant_consumed: false as const,
    runtime_performance_measured: false as const,
    provider_cost_measured: false as const,
    paired_effect_available: false as const,
    confirmation_case_access: false as const,
    control_expectations_authenticated: false as const,
    verifier_external_network_or_model_contact: "not_observed" as const,
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
    ...nextGuidance(assessmentId, action, viewState),
  }
}

function reviewedBasePublic(
  intent: ReviewedOfflineAssessmentIntent,
  action: "assess_answers" | "inspect_assessment",
  viewState: "terminal" | "activity_unknown",
) {
  return {
    schema: "goppi.reviewed_answer_assessment.v1" as const,
    action: action === "assess_answers" ? ("execute" as const) : ("show" as const),
    assessment_id: intent.assessment_id,
    case_source: {
      kind: "reviewed_inventory" as const,
      inventory_id: intent.case_source.inventory_id,
    },
    assessment_scope: {
      case_count: 1 as const,
      outcome: "binary" as const,
      comparative_design_available: false as const,
    },
    producer_claim: intent.producer_claim,
    submission_source: "operator_submitted" as const,
    input_binding_authenticated: true as const,
    inventory_review_authenticated: true as const,
    review_authority: "operator_declaration_unverified_identity" as const,
    reviewer_identity_authenticated: false as const,
    producer_execution_authenticated: false as const,
    runner_started_by_goppi: false as const,
    goppi_model_or_provider_port_called: false as const,
    credential_resolver_called: false as const,
    grant_consumed: false as const,
    runtime_performance_measured: false as const,
    provider_cost_measured: false as const,
    paired_effect_available: false as const,
    confirmation_case_access: false as const,
    control_expectations_authenticated: true as const,
    verifier_external_network_or_model_contact: "not_observed" as const,
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
    ...reviewedNextGuidance(
      intent.assessment_id,
      action === "assess_answers" ? "execute" : "show",
      viewState,
    ),
  }
}

function reviewedNextGuidance(
  assessmentId: string,
  action: "execute" | "show",
  viewState: "terminal" | "activity_unknown",
) {
  if (action === "execute")
    return { next_command: `goppi assessment show --assessment ${assessmentId} --human` }
  return {
    next_command: null,
    next_action:
      viewState === "terminal" ? "review_terminal_evidence" : "investigate_unresolved_activity",
  }
}

function nextGuidance(
  assessmentId: string,
  action: "assess_answers" | "inspect_assessment",
  viewState: "terminal" | "activity_unknown",
) {
  if (action === "assess_answers")
    return { next_command: `goppi evalset inspect-assessment --assessment ${assessmentId} --human` }
  return {
    next_command: null,
    next_action:
      viewState === "terminal" ? "review_terminal_evidence" : "investigate_unresolved_activity",
  }
}

function controlCounts(
  rows: readonly OfflineAssessmentStoredRow[],
): OfflineAssessmentControlCounts {
  const controls = rows.filter(({ slot_kind: kind }) => kind === "control")
  return {
    controls_planned: 2,
    controls_matched: controls.filter(({ matched }) => matched === true).length,
    controls_mismatched: controls.filter(
      ({ matched, disposition }) =>
        matched === false ||
        (matched === null &&
          disposition !== "operational_failure" &&
          disposition !== "not_started"),
    ).length,
    controls_operational: controls.filter(
      ({ disposition }) => disposition === "operational_failure",
    ).length,
    controls_unstarted:
      controls.filter(({ disposition }) => disposition === "not_started").length +
      (2 - controls.length),
  }
}

function caseCounts(
  rows: readonly OfflineAssessmentStoredRow[],
  submissions: readonly Readonly<{ case_id: string; kind: "answer" | "not_provided" }>[],
  countScope: "terminal_complete" | "authenticated_prefix",
): OfflineAssessmentCaseCounts {
  const provided = submissions.filter(({ kind }) => kind === "answer").length
  return {
    count_scope: countScope,
    cases_planned: submissions.length,
    submissions_provided: provided,
    cases_not_provided: submissions.length - provided,
    binary_true: rows.filter(({ disposition }) => disposition === "verifier_binary_true").length,
    binary_false: rows.filter(({ disposition }) => disposition === "verifier_binary_false").length,
    unknown: rows.filter(({ disposition }) => disposition === "verifier_unknown").length,
    indeterminate: rows.filter(({ disposition }) => disposition === "verifier_indeterminate")
      .length,
    operational_failure: rows.filter(({ disposition }) => disposition === "operational_failure")
      .length,
    not_started: rows.filter(({ disposition }) => disposition === "not_started").length,
  }
}

function publicCase(row: OfflineAssessmentStoredRow): OfflineAssessmentPublicCase {
  return {
    case_id: row.case_id,
    disposition: row.disposition,
    reason_code: row.reason_code,
    submission_fingerprint: row.submission_fingerprint,
  }
}

function terminalStatusFor(rows: readonly OfflineAssessmentStoredRow[]) {
  const controls = rows.filter(({ slot_kind: kind }) => kind === "control")
  if (controls.some(({ disposition }) => disposition === "operational_failure"))
    return "partial_operational" as const
  if (controls.some(({ matched }) => matched !== true)) return "blocked_controls" as const
  if (
    rows.some(
      ({ slot_kind: kind, disposition }) =>
        kind === "subject" && disposition === "operational_failure",
    )
  )
    return "partial_operational" as const
  return "complete" as const
}

function submissionFingerprint(
  key: Uint8Array,
  assessmentId: string,
  slotKind: "control" | "subject",
  slotId: string,
  answer: string,
) {
  return `hmac-sha256:${createHmac("sha256", key)
    .update("goppi:offline-assessment-submission-fingerprint:v1")
    .update(Buffer.from([0]))
    .update(assessmentId)
    .update(Buffer.from([0]))
    .update(slotKind)
    .update(Buffer.from([0]))
    .update(slotId)
    .update(Buffer.from([0]))
    .update(answer)
    .digest("hex")}`
}

function rawSha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}

function metadataBudget(): ReadProjectByteBudget {
  return { remainingBytes: OFFLINE_ASSESSMENT_LIMITS.maxMetadataBytes }
}

async function loadOfflineAssessmentIntegrityKey(
  projectRoot: string,
  options: Parameters<typeof loadLocalIntegrityKey>[1],
): Promise<Uint8Array> {
  try {
    return await loadLocalIntegrityKey(projectRoot, options)
  } catch (cause) {
    rethrowStoredAssessmentReadFailure(cause)
  }
}

function mapFailure(
  cause: unknown,
):
  | OfflineAssessmentError
  | NativeAutomationPolicyError
  | CaseInventoryError
  | NativeRunDirectoryError {
  if (cause instanceof NativeAutomationPolicyError) return cause
  if (cause instanceof NativeRunDirectoryError) return cause
  if (cause instanceof OfflineAssessmentError) return cause
  if (
    cause instanceof CaseInventoryError &&
    (cause.code === "ASSESSMENT_CASE_COUNT_UNSUPPORTED" ||
      cause.code === "ASSESSMENT_OUTCOME_UNSUPPORTED")
  )
    return cause
  if (
    cause instanceof ProjectArtifactTooLargeError ||
    cause instanceof ProjectReadBudgetExceededError
  )
    return new OfflineAssessmentError("OFFLINE_ASSESSMENT_LIMIT_EXCEEDED")
  if (cause instanceof SyntaxError || cause instanceof z.ZodError)
    return new OfflineAssessmentError("OFFLINE_ASSESSMENT_INPUT_INVALID")
  if (cause instanceof VerifierV2Error && cause.code === "VERIFIER_INPUT_LIMIT")
    return new OfflineAssessmentError("OFFLINE_ASSESSMENT_LIMIT_EXCEEDED", { cause })
  if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT")
    return new OfflineAssessmentError("OFFLINE_ASSESSMENT_IDENTITY_CONFLICT", { cause })
  if (cause instanceof LocalAaError) {
    return new OfflineAssessmentError(
      cause.code === "LOCAL_AA_IDENTITY_CONFLICT"
        ? "OFFLINE_ASSESSMENT_IDENTITY_CONFLICT"
        : "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
      { cause },
    )
  }
  return new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID", { cause })
}
