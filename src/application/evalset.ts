import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import {
  createEvalsetApprovalReceipt,
  createEvalsetDraft,
  type EvalsetApprovalReceipt,
  type EvalsetDraft,
  type EvalsetValidation,
  EvalsetWorkflowError,
  validateEvalsetDraft,
} from "../evalset/authoring.js"
import { PrivateConfirmArtifactSchema } from "../evalset/private-confirm-contracts.js"
import {
  type ApprovedEvalsetBundle,
  EvalsetStorageError,
  loadApprovedEvalset,
  loadEvalsetDraft,
  loadPrivateConfirm,
  storeApprovedEvalset,
  storeEvalsetDraft,
} from "../evalset/storage.js"
import { type AuthoringView, EvalsetSchema, type PartitionReceipt } from "../evalset/types.js"

const ProjectFileSchema = z.string().trim().min(1)

const DraftActionSchema = z
  .object({ projectFile: ProjectFileSchema, evalset: z.unknown(), privateConfirm: z.unknown() })
  .strict()

const LoadActionSchema = z
  .object({ projectFile: ProjectFileSchema, draft_digest: DigestSchema })
  .strict()

const ApproveActionSchema = z
  .object({
    projectFile: ProjectFileSchema,
    draft_digest: DigestSchema,
    reviewer_id: z.string(),
    leakage_checklist: z.unknown(),
    case_ids: z.unknown(),
    decided_at: z.string(),
  })
  .strict()

export type ApprovedEvalset = Readonly<{
  readonly receipt: EvalsetApprovalReceipt
  readonly partition: PartitionReceipt
  readonly authoring: AuthoringView
  readonly private_confirm_path: string
}>

/**
 * Drafts a caller's complete evaluation set, salt included, so it takes only a synthetic fixture:
 * the fixture pilot's public data. A curated evaluation set is drafted from an authoring spec,
 * where goppi generates the split salt.
 */
export async function draftEvalset(input: unknown): Promise<EvalsetDraft> {
  const parsed = DraftActionSchema.parse(input)
  if (EvalsetSchema.parse(parsed.evalset).classification !== "synthetic_fixture")
    throw new EvalsetWorkflowError("CURATED_DRAFT_REQUIRES_AUTHORING")
  const privateConfirm = PrivateConfirmArtifactSchema.parse(parsed.privateConfirm)
  const draft = createEvalsetDraft({
    schema: "goppi.evalset_draft.v1",
    evalset: parsed.evalset,
    private_confirm_digest: privateConfirm.content_digest,
  })
  await storeEvalsetDraft(parsed.projectFile, draft, privateConfirm)
  return draft
}

export async function validateEvalset(input: unknown): Promise<EvalsetValidation> {
  const parsed = parseLoadAction(input)
  const draft = await loadDraftForWorkflow(parsed.projectFile, parsed.draft_digest, false)
  const privateConfirm = await loadPrivateConfirm(parsed.projectFile, draft.evalset.content_digest)
  return validateEvalsetDraft({
    draft,
    private_confirm_digest: privateConfirm.artifact.content_digest,
    private_confirm_case_ids: privateConfirm.artifact.confirm_cases.map(
      ({ case_id: caseId }) => caseId,
    ),
  })
}

export async function approveEvalset(input: unknown): Promise<ApprovedEvalset> {
  const parsed = ApproveActionSchema.safeParse(input)
  if (!parsed.success) {
    throw new EvalsetWorkflowError("APPROVAL_INVALID")
  }
  const draft = await loadDraftForWorkflow(parsed.data.projectFile, parsed.data.draft_digest, true)
  const privateConfirm = await loadPrivateConfirm(
    parsed.data.projectFile,
    draft.evalset.content_digest,
  )
  const validation = validateEvalsetDraft({
    draft,
    private_confirm_digest: privateConfirm.artifact.content_digest,
    private_confirm_case_ids: privateConfirm.artifact.confirm_cases.map(
      ({ case_id: caseId }) => caseId,
    ),
  })
  const receipt = createApprovalReceipt(draft, validation, parsed.data)
  await storeApprovedEvalset(
    parsed.data.projectFile,
    draft,
    receipt,
    validation.partition,
    validation.authoring,
  )
  return {
    receipt,
    partition: validation.partition,
    authoring: validation.authoring,
    private_confirm_path: privateConfirm.path,
  }
}

export async function partitionEvalset(input: unknown): Promise<PartitionReceipt> {
  return (await loadApprovedForWorkflow(input)).partition
}

export async function showEvalsetAuthoring(input: unknown): Promise<AuthoringView> {
  return (await loadApprovedForWorkflow(input)).authoring
}

function parseLoadAction(input: unknown): z.infer<typeof LoadActionSchema> {
  const parsed = LoadActionSchema.safeParse(input)
  if (!parsed.success) {
    throw new EvalsetWorkflowError("APPROVAL_INVALID")
  }
  return parsed.data
}

function createApprovalReceipt(
  draft: EvalsetDraft,
  validation: EvalsetValidation,
  input: z.infer<typeof ApproveActionSchema>,
): EvalsetApprovalReceipt {
  try {
    return createEvalsetApprovalReceipt(draft, validation, {
      draft_digest: input.draft_digest,
      reviewer_id: input.reviewer_id,
      leakage_checklist: input.leakage_checklist,
      case_ids: input.case_ids,
      decided_at: input.decided_at,
    })
  } catch (cause) {
    if (cause instanceof EvalsetWorkflowError) {
      throw cause
    }
    throw new EvalsetWorkflowError("APPROVAL_INVALID")
  }
}

async function loadApprovedForWorkflow(input: unknown): Promise<ApprovedEvalsetBundle> {
  const parsed = parseLoadAction(input)
  return loadApprovedEvalset(parsed.projectFile, parsed.draft_digest)
}

async function loadDraftForWorkflow(
  projectFile: string,
  draftDigest: string,
  staleOnLoadError: boolean,
): Promise<EvalsetDraft> {
  try {
    return await loadEvalsetDraft(projectFile, draftDigest)
  } catch (cause) {
    if (
      staleOnLoadError &&
      cause instanceof EvalsetStorageError &&
      (cause.code === "ARTIFACT_NOT_FOUND" ||
        cause.code === "DRAFT_DIGEST_MISMATCH" ||
        cause.code === "STORED_ARTIFACT_INVALID")
    ) {
      throw new EvalsetWorkflowError("STALE_DRAFT_DIGEST")
    }
    throw cause
  }
}
