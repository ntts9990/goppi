import { z } from "zod"
import { AuthoredVerifierIdSchema } from "../../case-inventory/authored-case.js"
import {
  assertSingleCaseBinaryInventoryCapability,
  authorCaseInventory,
  createCaseInventoryReview,
} from "../../case-inventory/authoring.js"
import {
  CaseInventoryAuthoringSpecSchema,
  CaseInventoryCaseIdSchema,
  CaseInventoryError,
  CaseInventoryIdSchema,
  CaseInventoryReviewerIdSchema,
  CaseInventoryTokenSchema,
} from "../../case-inventory/contracts.js"
import { createCaseInventoryStore } from "../../case-inventory/storage.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  ensurePrivateProjectJsonTemplate,
  projectFileExists,
  type ReadProjectByteBudget,
  readProjectFile,
} from "../../project/artifacts.js"
import { canonicalProjectRoot } from "../../project/private-filesystem.js"
import {
  captureUtf8FinalMessageSource,
  type Utf8FinalMessageSourceCapture,
} from "../../project/source-capture.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import {
  checkNativeAaContent,
  sealNativeAa,
  verifyNativeAa,
} from "../local-aa/native-authentication.js"
import {
  OFFLINE_ASSESSMENT_LIMITS,
  OfflineAssessmentIdSchema,
  OfflineAssessmentProducerClaimSchema,
  OfflineAssessmentResourcesSchema,
} from "./contracts.js"
import {
  createAssessmentInputBinding,
  createAssessmentPrivateCapture,
  createReviewedAnswerSetRecord,
  readAssessmentPrivateCapture,
} from "./reviewed-contracts.js"
import { createOfflineAssessmentStore } from "./store.js"

const PreparedCaseSourceSchema = z
  .object({
    inventory_id: CaseInventoryIdSchema,
    inventory_digest: DigestSchema,
    private_closure_tag: DigestSchema,
  })
  .strict()
  .readonly()

const PreparedSourceIdentitySchema = z
  .object({
    source_path: z.string().min(1).max(4096),
    private_capture_digest: DigestSchema,
    raw_sha256: DigestSchema,
    source_byte_length: z
      .number()
      .int()
      .nonnegative()
      .max(OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes),
    decoded_string_identity: DigestSchema,
  })
  .strict()
  .readonly()

const ReviewedPreparationWorksheetPayloadSchema = z
  .object({
    schema: z.literal("goppi.reviewed_assessment_preparation_worksheet.v1"),
    status: z.literal("pending_human_review"),
    assessment_id: OfflineAssessmentIdSchema,
    case_source: PreparedCaseSourceSchema,
    case_id: CaseInventoryCaseIdSchema,
    source: PreparedSourceIdentitySchema,
    verifier: z
      .object({
        verifier_id: AuthoredVerifierIdSchema,
        verifier_identity_digest: DigestSchema,
        source_digest: DigestSchema,
        profile_identity_digest: DigestSchema,
        protocol: z.literal("json_stdio_assessment_v1"),
      })
      .strict()
      .readonly(),
    resources: OfflineAssessmentResourcesSchema,
    producer_claim: OfflineAssessmentProducerClaimSchema,
    control_ids: z.tuple([CaseInventoryTokenSchema, CaseInventoryTokenSchema]).readonly(),
  })
  .strict()
  .readonly()
export const ReviewedPreparationWorksheetSchema = ReviewedPreparationWorksheetPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "reviewed-assessment-preparation-worksheet", context),
  )
export type ReviewedPreparationWorksheet = z.infer<typeof ReviewedPreparationWorksheetSchema>

export const ReviewedPreparationDeclarationSchema = z
  .object({
    schema: z.literal("goppi.reviewed_assessment_declaration.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    worksheet_path: z.string().min(1).max(512),
    worksheet_digest: DigestSchema,
    reviewer_id: CaseInventoryReviewerIdSchema,
    reviewed_at: z.string().datetime(),
    approved: z.literal(true),
    instructions_and_private_material_reviewed: z.boolean(),
    controls_reviewed: z.boolean(),
    verifier_source_reviewed: z.boolean(),
    source_claims_reviewed: z.boolean(),
    source_and_mapping_reviewed: z.literal(true),
    resources_reviewed: z.literal(true),
    producer_claim_reviewed: z.literal(true),
    verifier_reference_reviewed: z.literal(true),
    control_references_reviewed: z.literal(true),
    trusted_local_verifier_filesystem_and_network_access_acknowledged: z.literal(true),
    subject_answer_seen_before_decision: z.literal(true),
    external_exposure: z.enum(["none_known", "known", "unknown"]),
  })
  .strict()
  .readonly()
export type ReviewedPreparationDeclaration = z.infer<typeof ReviewedPreparationDeclarationSchema>

export const ReviewedPreparationDeclarationTemplateSchema = z
  .object({
    schema: z.literal("goppi.reviewed_assessment_declaration.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    worksheet_path: z.string().min(1).max(512),
    worksheet_digest: DigestSchema,
    reviewer_id: z.null(),
    reviewed_at: z.null(),
    approved: z.literal(false),
    instructions_and_private_material_reviewed: z.literal(false),
    controls_reviewed: z.literal(false),
    verifier_source_reviewed: z.literal(false),
    source_claims_reviewed: z.literal(false),
    source_and_mapping_reviewed: z.literal(false),
    resources_reviewed: z.literal(false),
    producer_claim_reviewed: z.literal(false),
    verifier_reference_reviewed: z.literal(false),
    control_references_reviewed: z.literal(false),
    trusted_local_verifier_filesystem_and_network_access_acknowledged: z.literal(false),
    subject_answer_seen_before_decision: z.null(),
    external_exposure: z.null(),
  })
  .strict()
  .readonly()
export type ReviewedPreparationDeclarationTemplate = z.infer<
  typeof ReviewedPreparationDeclarationTemplateSchema
>

export type ReviewedPreparationErrorCode =
  | "REVIEWED_PREPARATION_BINDING_MISMATCH"
  | "REVIEWED_PREPARATION_ALREADY_REVIEWED"
  | "REVIEWED_PREPARATION_ADVANCED_STATE"
  | "REVIEWED_PREPARATION_CAPTURE_MISSING"
  | "REVIEWED_PREPARATION_CASE_MISSING"
  | "REVIEWED_PREPARATION_CASE_REVIEW_REQUIRED"
  | "REVIEWED_PREPARATION_IMMUTABLE_CONFLICT"
  | "REVIEWED_PREPARATION_INCOMPLETE_STATE"
  | "REVIEWED_PREPARATION_SOURCE_DRIFT"
  | "REVIEWED_PREPARATION_WORKSHEET_INVALID"

export class ReviewedPreparationError extends Error {
  readonly name = "ReviewedPreparationError"

  constructor(
    readonly code: ReviewedPreparationErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export type PreparedReviewedOfflineAssessment = Readonly<{
  assessment_id: string
  worksheet_path: string
  declaration_template_path: string
  inventory_id: string
  private_capture_digest: string
  ready_for_assessment: false
  assessment_started: false
}>

const PRE_CAPTURED_FINAL_ANSWER = Symbol("goppi.pre-captured-reviewed-final-answer")
const preCapturedFinalAnswers = new WeakMap<
  PreCapturedReviewedFinalAnswer,
  Readonly<{
    projectRoot: string
    sourcePath: string
    capture: Utf8FinalMessageSourceCapture
  }>
>()

export type PreCapturedReviewedFinalAnswer = Readonly<{
  [PRE_CAPTURED_FINAL_ANSWER]: true
  projectRoot: string
  sourcePath: string
  capture: Utf8FinalMessageSourceCapture
}>

/** Internal handoff for component authoring so its flight identity and durable write use one capture. */
export async function captureReviewedFinalAnswer(input: {
  readonly projectRoot: string
  readonly finalAnswerPath: string
}): Promise<PreCapturedReviewedFinalAnswer> {
  const projectRoot = await canonicalProjectRoot(input.projectRoot)
  const capture = await captureUtf8FinalMessageSource({
    projectRoot,
    sourcePath: input.finalAnswerPath,
    maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes,
  })
  const handoff: PreCapturedReviewedFinalAnswer = Object.freeze({
    [PRE_CAPTURED_FINAL_ANSWER]: true as const,
    projectRoot,
    sourcePath: input.finalAnswerPath,
    capture,
  })
  preCapturedFinalAnswers.set(handoff, { projectRoot, sourcePath: input.finalAnswerPath, capture })
  return handoff
}

export type ReviewedOfflineAssessmentPreparation = Readonly<{
  assessment_id: string
  inventory_review_digest: string
  input_binding_digest: string
  reviewed_spec_digest: string
  case_review: Readonly<{
    reused: boolean
    reviewer_id: string
    decided_at: string
    identity_authenticated: false
  }>
  ready_for_assessment: true
  assessment_started: false
}>

/**
 * Authenticates any preparation prefix for an assessment whose component spec is absent.
 * A valid prefix is still occupied: without the original spec it cannot be adopted safely.
 */
export async function assertReviewedPreparationAuthoringVacant(input: {
  readonly projectRoot: string
  readonly assessmentId: string
  readonly key: Uint8Array
}): Promise<void> {
  const assessmentId = OfflineAssessmentIdSchema.parse(input.assessmentId)
  const budget = readBudget()
  const store = createOfflineAssessmentStore({
    projectRoot: input.projectRoot,
    assessmentId,
    key: input.key,
    budget,
  })
  const worksheetPath = worksheetPathFor(assessmentId)
  const worksheetExists = await projectFileExists(input.projectRoot, worksheetPath)
  const assessmentExists = await store.hasAnyArtifacts()
  if (!worksheetExists && !assessmentExists) return

  if (worksheetExists) await readWorksheet(input.projectRoot, worksheetPath, budget, input.key)
  if (assessmentExists) {
    await store.assertLayout()
    const privateCapture = await store.readPrivateCapture()
    const inputBinding = await store.readInputBinding()
    const reviewedSpec = await store.readReviewedSpec()
    const intent = await store.readAnyIntent()
    if (intent !== undefined)
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_ADVANCED_STATE")
    if (inputBinding !== undefined || reviewedSpec !== undefined)
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_ALREADY_REVIEWED")
    if (privateCapture !== undefined)
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_IMMUTABLE_CONFLICT")
  }
  throw new ReviewedPreparationError("REVIEWED_PREPARATION_INCOMPLETE_STATE")
}

export async function prepareReviewedOfflineAssessment(input: {
  readonly projectRoot: string
  readonly assessmentId: string
  readonly caseSpec: unknown
  readonly finalAnswerPath: string
  readonly resources: unknown
  readonly producerClaim: unknown
  readonly preCapturedFinalAnswer?: PreCapturedReviewedFinalAnswer
  readonly testHooks?: Readonly<{
    beforeWorksheetClaim?: () => void | Promise<void>
  }>
}): Promise<PreparedReviewedOfflineAssessment> {
  const assessmentId = OfflineAssessmentIdSchema.parse(input.assessmentId)
  const resources = OfflineAssessmentResourcesSchema.parse(input.resources)
  const producerClaim = OfflineAssessmentProducerClaimSchema.parse(input.producerClaim)
  const caseSpec = CaseInventoryAuthoringSpecSchema.parse(input.caseSpec)
  if (caseSpec.cases.length !== 1) throw new CaseInventoryError("ASSESSMENT_CASE_COUNT_UNSUPPORTED")
  if (caseSpec.verifier.outcome !== "binary")
    throw new CaseInventoryError("ASSESSMENT_OUTCOME_UNSUPPORTED")
  const captured =
    input.preCapturedFinalAnswer === undefined
      ? await captureUtf8FinalMessageSource({
          projectRoot: input.projectRoot,
          sourcePath: input.finalAnswerPath,
          maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes,
        })
      : await requireMatchingPreCapturedFinalAnswer(
          input.projectRoot,
          input.finalAnswerPath,
          input.preCapturedFinalAnswer,
        )
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: true })
  const authored = authorCaseInventory(caseSpec, key)
  assertSingleCaseBinaryInventoryCapability(authored)
  const rawBytes = Buffer.from(captured.raw_bytes_base64, "base64")
  const privateCapture = createAssessmentPrivateCapture(
    { assessment_id: assessmentId, raw_bytes: rawBytes },
    key,
  )
  const privateCase = authored.private_closure.cases[0]
  if (privateCase === undefined)
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_CASE_MISSING")
  const worksheet = sealNativeAa(
    ReviewedPreparationWorksheetSchema,
    "reviewed-assessment-preparation-worksheet",
    ReviewedPreparationWorksheetPayloadSchema.parse({
      schema: "goppi.reviewed_assessment_preparation_worksheet.v1",
      status: "pending_human_review",
      assessment_id: assessmentId,
      case_source: {
        inventory_id: authored.inventory.inventory_id,
        inventory_digest: authored.inventory.content_digest,
        private_closure_tag: authored.inventory.private_closure_tag,
      },
      case_id: privateCase.case_id,
      source: {
        source_path: input.finalAnswerPath,
        private_capture_digest: privateCapture.content_digest,
        raw_sha256: captured.raw_sha256,
        source_byte_length: rawBytes.byteLength,
        decoded_string_identity: captured.decoded_string_identity,
      },
      verifier: {
        verifier_id: authored.private_closure.verifier.verifier_id,
        verifier_identity_digest: privateCase.verifier_identity_digest,
        source_digest: authored.private_closure.verifier.source_digest,
        profile_identity_digest: authored.private_closure.verifier.profile_identity_digest,
        protocol: authored.private_closure.verifier.protocol,
      },
      resources,
      producer_claim: producerClaim,
      control_ids: [privateCase.controls[0].control_id, privateCase.controls[1].control_id],
    }),
    key,
  )
  const budget = readBudget()
  const inventoryStore = createCaseInventoryStore({ projectRoot: input.projectRoot, key, budget })
  const assessmentStore = createOfflineAssessmentStore({
    projectRoot: input.projectRoot,
    assessmentId,
    key,
    budget,
  })
  const worksheetPath = worksheetPathFor(assessmentId)
  await claimPreparationIdentity({
    projectRoot: input.projectRoot,
    worksheet,
    worksheetPath,
    authored,
    privateCapture,
    inventoryStore,
    assessmentStore,
    key,
    budget,
    ...(input.testHooks?.beforeWorksheetClaim === undefined
      ? {}
      : { beforeWorksheetClaim: input.testHooks.beforeWorksheetClaim }),
  })
  await inventoryStore.writeInventory(authored)
  await assessmentStore.writePrivateCapture(privateCapture)
  const declarationTemplatePath = declarationTemplatePathFor(assessmentId)
  await ensurePrivateProjectJsonTemplate(
    input.projectRoot,
    declarationTemplatePath,
    createDeclarationTemplate(assessmentId, worksheetPath, worksheet.content_digest),
  )
  await assertAssessmentPending(assessmentStore)
  return Object.freeze({
    assessment_id: assessmentId,
    worksheet_path: worksheetPath,
    declaration_template_path: declarationTemplatePath,
    inventory_id: authored.inventory.inventory_id,
    private_capture_digest: privateCapture.content_digest,
    ready_for_assessment: false,
    assessment_started: false,
  })
}

async function requireMatchingPreCapturedFinalAnswer(
  projectRoot: string,
  sourcePath: string,
  value: PreCapturedReviewedFinalAnswer,
): Promise<Utf8FinalMessageSourceCapture> {
  const captured = preCapturedFinalAnswers.get(value)
  if (
    captured === undefined ||
    captured.projectRoot !== (await canonicalProjectRoot(projectRoot)) ||
    captured.sourcePath !== sourcePath
  )
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_SOURCE_DRIFT")
  return captured.capture
}

export async function reviewPreparedOfflineAssessment(input: {
  readonly projectRoot: string
  readonly assessmentId: string
  readonly declaration: unknown
  readonly testHooks?: Readonly<{ afterInventoryReview?: () => void | Promise<void> }>
}): Promise<ReviewedOfflineAssessmentPreparation> {
  const assessmentId = OfflineAssessmentIdSchema.parse(input.assessmentId)
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: false })
  const budget = readBudget()
  const assessmentStore = createOfflineAssessmentStore({
    projectRoot: input.projectRoot,
    assessmentId,
    key,
    budget,
  })
  await assertAssessmentNotStarted(assessmentStore)
  const declaration = ReviewedPreparationDeclarationSchema.parse(input.declaration)
  const worksheetPath = worksheetPathFor(assessmentId)
  const worksheet = await readWorksheet(input.projectRoot, worksheetPath, budget, key)
  if (
    worksheet.assessment_id !== assessmentId ||
    declaration.assessment_id !== assessmentId ||
    declaration.worksheet_path !== worksheetPath ||
    declaration.worksheet_digest !== worksheet.content_digest
  )
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_BINDING_MISMATCH")
  const inventoryStore = createCaseInventoryStore({ projectRoot: input.projectRoot, key, budget })
  const authored = await inventoryStore.readInventory(worksheet.case_source.inventory_id)
  assertSingleCaseBinaryInventoryCapability(authored)
  const capture = await assessmentStore.readPrivateCapture()
  if (capture === undefined)
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_CAPTURE_MISSING")
  const decodedCapture = readAssessmentPrivateCapture(capture, key)
  assertPreparedBindings(worksheet, authored, decodedCapture.capture)
  const currentSource = await captureUtf8FinalMessageSource({
    projectRoot: input.projectRoot,
    sourcePath: worksheet.source.source_path,
    maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes,
  })
  if (
    currentSource.raw_bytes_base64 !== decodedCapture.capture.raw_bytes_base64 ||
    currentSource.raw_sha256 !== worksheet.source.raw_sha256 ||
    currentSource.decoded_string_identity !== worksheet.source.decoded_string_identity
  )
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_SOURCE_DRIFT")

  const existingInventoryReview = await readExistingInventoryReview(
    inventoryStore,
    authored.inventory.inventory_id,
  )
  if (
    existingInventoryReview === undefined &&
    (!declaration.instructions_and_private_material_reviewed ||
      !declaration.controls_reviewed ||
      !declaration.verifier_source_reviewed ||
      !declaration.source_claims_reviewed)
  )
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_CASE_REVIEW_REQUIRED")
  const inventoryReview =
    existingInventoryReview ??
    createCaseInventoryReview(
      authored,
      {
        schema: "goppi.case_inventory_review_input.v1",
        inventory_id: authored.inventory.inventory_id,
        inventory_digest: authored.inventory.content_digest,
        private_closure_tag: authored.inventory.private_closure_tag,
        case_ids: [worksheet.case_id],
        reviewer_id: declaration.reviewer_id,
        decided_at: declaration.reviewed_at,
        decision: "approved",
        review_scope: {
          instructions_and_private_material_reviewed:
            declaration.instructions_and_private_material_reviewed,
          controls_reviewed: declaration.controls_reviewed,
          verifier_source_reviewed: declaration.verifier_source_reviewed,
          source_claims_reviewed: declaration.source_claims_reviewed,
        },
        exposure: {
          subject_answer_seen_before_decision: declaration.subject_answer_seen_before_decision,
          external_exposure: declaration.external_exposure,
        },
      },
      key,
    )
  const binding = createAssessmentInputBinding(
    {
      assessment_id: assessmentId,
      case_id: worksheet.case_id,
      private_capture: capture,
      reviewer_id: declaration.reviewer_id,
      reviewed_at: declaration.reviewed_at,
    },
    key,
  )
  const record = createReviewedAnswerSetRecord(
    {
      schema: "goppi.reviewed_answer_set_record.v1",
      spec: {
        schema: "goppi.reviewed_answer_set.v1",
        assessment_id: assessmentId,
        case_source: {
          kind: "reviewed_inventory",
          inventory_id: authored.inventory.inventory_id,
          inventory_digest: authored.inventory.content_digest,
          private_closure_tag: authored.inventory.private_closure_tag,
          review_receipt_tag: inventoryReview.authentication_tag,
        },
        input_binding_digest: binding.content_digest,
        verifier: worksheet.verifier,
        resources: worksheet.resources,
        producer_claim: worksheet.producer_claim,
        subject: {
          case_id: worksheet.case_id,
          mapping_index: 0,
          decoded_string_identity: capture.decoded_string_identity,
        },
        control_ids: worksheet.control_ids,
      },
      reviewer_id: declaration.reviewer_id,
      reviewed_at: declaration.reviewed_at,
      review_scope: {
        instructions_and_private_material_reviewed:
          declaration.instructions_and_private_material_reviewed,
        controls_reviewed: declaration.controls_reviewed,
        verifier_source_reviewed: declaration.verifier_source_reviewed,
        source_claims_reviewed: declaration.source_claims_reviewed,
        resources_reviewed: declaration.resources_reviewed,
        producer_claim_reviewed: declaration.producer_claim_reviewed,
        case_source_and_input_mapping_reviewed: declaration.source_and_mapping_reviewed,
        verifier_reference_reviewed: declaration.verifier_reference_reviewed,
        control_references_reviewed: declaration.control_references_reviewed,
        trusted_local_verifier_filesystem_and_network_access_acknowledged:
          declaration.trusted_local_verifier_filesystem_and_network_access_acknowledged,
      },
      review_exposure: {
        subject_answer_seen_before_decision: declaration.subject_answer_seen_before_decision,
        external_exposure: declaration.external_exposure,
      },
    },
    key,
  )

  if (existingInventoryReview === undefined) await inventoryStore.writeReview(inventoryReview)
  await input.testHooks?.afterInventoryReview?.()
  await assessmentStore.writeInputBinding(binding)
  await assessmentStore.writeReviewedSpec(record)
  await assessmentStore.assertLayout()
  return Object.freeze({
    assessment_id: assessmentId,
    inventory_review_digest: inventoryReview.content_digest,
    input_binding_digest: binding.content_digest,
    reviewed_spec_digest: record.content_digest,
    case_review: Object.freeze({
      reused: existingInventoryReview !== undefined,
      reviewer_id: inventoryReview.reviewer_id,
      decided_at: inventoryReview.decided_at,
      identity_authenticated: false as const,
    }),
    ready_for_assessment: true,
    assessment_started: false,
  })
}

async function readExistingInventoryReview(
  store: ReturnType<typeof createCaseInventoryStore>,
  inventoryId: string,
) {
  try {
    return (await store.readReviewedInventory(inventoryId)).review
  } catch (cause) {
    if (cause instanceof CaseInventoryError && cause.code === "CASE_INVENTORY_REVIEW_MISSING")
      return undefined
    throw cause
  }
}

export type ReviewedAssessmentReviewPacket = Readonly<{
  schema: "goppi.reviewed_assessment_review_packet.v1"
  privacy: "private_human_review_only"
  assessment_id: string
  worksheet: Readonly<{ path: string; content_digest: string }>
  case_source: ReviewedPreparationWorksheet["case_source"]
  existing_case_review: Readonly<{
    reviewer_id: string
    decided_at: string
    review_receipt_tag: string
    subject_answer_seen_before_decision: boolean
    external_exposure: "none_known" | "known" | "unknown"
    identity_authenticated: false
  }> | null
  case: Readonly<{
    case_id: string
    instruction: string
    private_material: string
    source: Readonly<{
      kind: "git_pr" | "manual" | "synthetic"
      reference: string
      claim_digest: string
    }>
    controls: readonly Readonly<{
      control_id: string
      assistant_output: string
      assistant_output_utf8_base64: string
      expected_binary: boolean
      output_digest: string
    }>[]
  }>
  verifier: Readonly<{
    verifier_id: string
    outcome: "binary" | "scalar"
    protocol: "json_stdio_assessment_v1"
    verifier_body: string
    source_digest: string
    profile_identity_digest: string
    verifier_identity_digest: string
  }>
  selected_final_answer: Readonly<{
    source_path: string
    raw_bytes_base64: string
    text: string
    raw_sha256: string
    source_byte_length: number
    decoded_string_identity: string
    decode_profile: "utf8_strict_v1"
    private_capture_digest: string
  }>
  resources: ReviewedPreparationWorksheet["resources"]
  producer_claim: ReviewedPreparationWorksheet["producer_claim"]
}>

/** Explicit private review surface. Callers must not place this packet in ordinary output. */
export async function loadReviewedAssessmentReviewPacket(input: {
  readonly projectRoot: string
  readonly assessmentId: string
}): Promise<ReviewedAssessmentReviewPacket> {
  const assessmentId = OfflineAssessmentIdSchema.parse(input.assessmentId)
  const key = await loadLocalIntegrityKey(input.projectRoot, { create: false })
  const budget = readBudget()
  const assessmentStore = createOfflineAssessmentStore({
    projectRoot: input.projectRoot,
    assessmentId,
    key,
    budget,
  })
  await assertAssessmentPending(assessmentStore)
  const worksheetPath = worksheetPathFor(assessmentId)
  const worksheet = await readWorksheet(input.projectRoot, worksheetPath, budget, key)
  const inventoryStore = createCaseInventoryStore({ projectRoot: input.projectRoot, key, budget })
  const authored = await inventoryStore.readInventory(worksheet.case_source.inventory_id)
  const existingCaseReview = await readExistingInventoryReview(
    inventoryStore,
    authored.inventory.inventory_id,
  )
  const capture = await assessmentStore.readPrivateCapture()
  if (capture === undefined)
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_CAPTURE_MISSING")
  const decoded = readAssessmentPrivateCapture(capture, key)
  assertSingleCaseBinaryInventoryCapability(authored)
  assertPreparedBindings(worksheet, authored, decoded.capture)
  const privateCase = authored.private_closure.cases[0]
  if (privateCase === undefined)
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_CASE_MISSING")
  return Object.freeze({
    schema: "goppi.reviewed_assessment_review_packet.v1",
    privacy: "private_human_review_only",
    assessment_id: assessmentId,
    worksheet: Object.freeze({ path: worksheetPath, content_digest: worksheet.content_digest }),
    case_source: worksheet.case_source,
    existing_case_review:
      existingCaseReview === undefined
        ? null
        : Object.freeze({
            reviewer_id: existingCaseReview.reviewer_id,
            decided_at: existingCaseReview.decided_at,
            review_receipt_tag: existingCaseReview.authentication_tag,
            subject_answer_seen_before_decision:
              existingCaseReview.exposure.subject_answer_seen_before_decision,
            external_exposure: existingCaseReview.exposure.external_exposure,
            identity_authenticated: false as const,
          }),
    case: Object.freeze({
      case_id: privateCase.case_id,
      instruction: privateCase.instruction,
      private_material: privateCase.private_material,
      source: privateCase.source,
      controls: Object.freeze(
        privateCase.controls.map((control) =>
          Object.freeze({
            control_id: control.control_id,
            assistant_output: control.assistant_output,
            assistant_output_utf8_base64: Buffer.from(control.assistant_output, "utf8").toString(
              "base64",
            ),
            expected_binary: control.expected_binary,
            output_digest: control.output_digest,
          }),
        ),
      ),
    }),
    verifier: Object.freeze({
      ...authored.private_closure.verifier,
      verifier_identity_digest: privateCase.verifier_identity_digest,
    }),
    selected_final_answer: Object.freeze({
      source_path: worksheet.source.source_path,
      raw_bytes_base64: capture.raw_bytes_base64,
      text: decoded.decoded_string,
      raw_sha256: capture.raw_sha256,
      source_byte_length: capture.source_byte_length,
      decoded_string_identity: capture.decoded_string_identity,
      decode_profile: capture.decode_profile,
      private_capture_digest: capture.content_digest,
    }),
    resources: worksheet.resources,
    producer_claim: worksheet.producer_claim,
  })
}

async function claimPreparationIdentity(input: {
  readonly projectRoot: string
  readonly worksheet: ReviewedPreparationWorksheet
  readonly worksheetPath: string
  readonly authored: ReturnType<typeof authorCaseInventory>
  readonly privateCapture: ReturnType<typeof createAssessmentPrivateCapture>
  readonly inventoryStore: ReturnType<typeof createCaseInventoryStore>
  readonly assessmentStore: ReturnType<typeof createOfflineAssessmentStore>
  readonly key: Uint8Array
  readonly budget: ReadProjectByteBudget
  readonly beforeWorksheetClaim?: () => void | Promise<void>
}): Promise<void> {
  const worksheetExists = await projectFileExists(input.projectRoot, input.worksheetPath)
  const assessmentExists = await input.assessmentStore.hasAnyArtifacts()
  let existingCapture: ReturnType<typeof createAssessmentPrivateCapture> | undefined
  if (assessmentExists) {
    await input.assessmentStore.assertLayout()
    const intent = await input.assessmentStore.readAnyIntent()
    if (intent !== undefined)
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_ADVANCED_STATE")
    const binding = await input.assessmentStore.readInputBinding()
    const reviewedSpec = await input.assessmentStore.readReviewedSpec()
    existingCapture = await input.assessmentStore.readPrivateCapture()
    if (binding !== undefined || reviewedSpec !== undefined)
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_ALREADY_REVIEWED")
    if (existingCapture === undefined)
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_INCOMPLETE_STATE")
    if (canonicalJson(existingCapture) !== canonicalJson(input.privateCapture))
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_IMMUTABLE_CONFLICT")
  }
  if (worksheetExists) {
    const existing = await readWorksheet(
      input.projectRoot,
      input.worksheetPath,
      input.budget,
      input.key,
    )
    if (canonicalJson(existing) !== canonicalJson(input.worksheet))
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_IMMUTABLE_CONFLICT")
    await assertCompatibleInventoryPrefix(
      input.inventoryStore,
      existing.case_source.inventory_id,
      input.authored,
      existingCapture === undefined,
    )
  } else if (existingCapture !== undefined) {
    // Recovery for the original capture-before-worksheet ordering. That ordering always wrote
    // the inventory first, so both authenticated prefixes must match before claiming identity.
    await assertCompatibleInventoryPrefix(
      input.inventoryStore,
      input.worksheet.case_source.inventory_id,
      input.authored,
      false,
    )
  }
  await input.beforeWorksheetClaim?.()
  const claim = await ensurePrivateProjectJsonTemplate(
    input.projectRoot,
    input.worksheetPath,
    input.worksheet,
  )
  if (claim === "existing") {
    const existing = await readWorksheet(
      input.projectRoot,
      input.worksheetPath,
      input.budget,
      input.key,
    )
    if (canonicalJson(existing) !== canonicalJson(input.worksheet))
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_IMMUTABLE_CONFLICT")
  }
}

async function assertCompatibleInventoryPrefix(
  store: ReturnType<typeof createCaseInventoryStore>,
  inventoryId: string,
  authored: ReturnType<typeof authorCaseInventory>,
  allowIncomplete: boolean,
): Promise<void> {
  try {
    const existing = await store.readInventory(inventoryId)
    if (canonicalJson(existing) !== canonicalJson(authored))
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_IMMUTABLE_CONFLICT")
  } catch (cause) {
    if (
      allowIncomplete &&
      cause instanceof CaseInventoryError &&
      cause.code === "CASE_INVENTORY_INCOMPLETE"
    )
      return
    throw cause
  }
}

async function assertAssessmentNotStarted(
  store: ReturnType<typeof createOfflineAssessmentStore>,
): Promise<void> {
  if (!(await store.hasAnyArtifacts())) return
  await store.assertLayout()
  if ((await store.readAnyIntent()) !== undefined)
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_ADVANCED_STATE")
}

async function assertAssessmentPending(
  store: ReturnType<typeof createOfflineAssessmentStore>,
): Promise<void> {
  await store.assertLayout()
  if ((await store.readAnyIntent()) !== undefined)
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_ADVANCED_STATE")
  if (
    (await store.readInputBinding()) !== undefined ||
    (await store.readReviewedSpec()) !== undefined
  )
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_ALREADY_REVIEWED")
}

function assertPreparedBindings(
  worksheet: ReviewedPreparationWorksheet,
  authored: ReturnType<typeof authorCaseInventory>,
  capture: ReturnType<typeof readAssessmentPrivateCapture>["capture"],
): void {
  const privateCase = authored.private_closure.cases[0]
  if (
    privateCase === undefined ||
    worksheet.case_source.inventory_id !== authored.inventory.inventory_id ||
    worksheet.case_source.inventory_digest !== authored.inventory.content_digest ||
    worksheet.case_source.private_closure_tag !== authored.inventory.private_closure_tag ||
    worksheet.case_id !== privateCase.case_id ||
    worksheet.source.private_capture_digest !== capture.content_digest ||
    worksheet.source.raw_sha256 !== capture.raw_sha256 ||
    worksheet.source.source_byte_length !== capture.source_byte_length ||
    worksheet.source.decoded_string_identity !== capture.decoded_string_identity ||
    worksheet.verifier.verifier_id !== authored.private_closure.verifier.verifier_id ||
    worksheet.verifier.verifier_identity_digest !== privateCase.verifier_identity_digest ||
    worksheet.verifier.source_digest !== authored.private_closure.verifier.source_digest ||
    worksheet.verifier.profile_identity_digest !==
      authored.private_closure.verifier.profile_identity_digest ||
    worksheet.verifier.protocol !== authored.private_closure.verifier.protocol ||
    worksheet.control_ids[0] !== privateCase.controls[0].control_id ||
    worksheet.control_ids[1] !== privateCase.controls[1].control_id
  )
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_BINDING_MISMATCH")
}

async function readWorksheet(
  projectRoot: string,
  worksheetPath: string,
  budget: ReadProjectByteBudget,
  key: Uint8Array,
): Promise<ReviewedPreparationWorksheet> {
  const text = await readProjectFile(projectRoot, worksheetPath, {
    maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxSpecBytes,
    budget,
  })
  try {
    const raw = JSON.parse(text) as unknown
    const worksheet = verifyNativeAa(
      ReviewedPreparationWorksheetSchema,
      "reviewed-assessment-preparation-worksheet",
      raw,
      key,
    )
    if (text !== `${canonicalJson(worksheet)}\n`)
      throw new ReviewedPreparationError("REVIEWED_PREPARATION_WORKSHEET_INVALID")
    return worksheet
  } catch (cause) {
    if (cause instanceof ReviewedPreparationError) throw cause
    throw new ReviewedPreparationError("REVIEWED_PREPARATION_WORKSHEET_INVALID", { cause })
  }
}

function createDeclarationTemplate(
  assessmentId: string,
  worksheetPath: string,
  worksheetDigest: string,
): ReviewedPreparationDeclarationTemplate {
  return ReviewedPreparationDeclarationTemplateSchema.parse({
    schema: "goppi.reviewed_assessment_declaration.v1",
    assessment_id: assessmentId,
    worksheet_path: worksheetPath,
    worksheet_digest: worksheetDigest,
    reviewer_id: null,
    reviewed_at: null,
    approved: false,
    instructions_and_private_material_reviewed: false,
    controls_reviewed: false,
    verifier_source_reviewed: false,
    source_claims_reviewed: false,
    source_and_mapping_reviewed: false,
    resources_reviewed: false,
    producer_claim_reviewed: false,
    verifier_reference_reviewed: false,
    control_references_reviewed: false,
    trusted_local_verifier_filesystem_and_network_access_acknowledged: false,
    subject_answer_seen_before_decision: null,
    external_exposure: null,
  })
}

function worksheetPathFor(assessmentId: string): string {
  return `.goppi/authoring/offline-assessment-review-${assessmentId}.json`
}

function declarationTemplatePathFor(assessmentId: string): string {
  return `.goppi/authoring/offline-assessment-declaration-${assessmentId}.json`
}

function readBudget(): ReadProjectByteBudget {
  return { remainingBytes: OFFLINE_ASSESSMENT_LIMITS.maxMetadataBytes }
}
