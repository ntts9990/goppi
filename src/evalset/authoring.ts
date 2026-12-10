import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { Base64Salt32Schema, DigestSchema } from "../contracts/common.js"
import {
  assignSplit,
  createAuthoringView,
  partitionEvalset,
  verifyPartitionReceipt,
} from "./split.js"
import { AuthoringViewSchema, EvalsetSchema, PartitionReceiptSchema } from "./types.js"

const WORKFLOW_CODES = [
  "APPROVAL_INVALID",
  "CASE_LIST_MISMATCH",
  "CONFIRM_PARTITION_EMPTY",
  "CURATED_DRAFT_REQUIRES_AUTHORING",
  "DUPLICATE_CASE_ID",
  "EXPLORE_PARTITION_EMPTY",
  "PRIVATE_CONFIRM_CASES_MISMATCH",
  "PRIVATE_CONFIRM_DIGEST_MISMATCH",
  "STALE_DRAFT_DIGEST",
] as const

export type EvalsetWorkflowCode = (typeof WORKFLOW_CODES)[number]

export class EvalsetWorkflowError extends Error {
  readonly code: EvalsetWorkflowCode

  constructor(code: EvalsetWorkflowCode) {
    super(code)
    this.name = "EvalsetWorkflowError"
    this.code = code
  }
}

export const LeakageChecklistSchema = z
  .object({
    no_solution_diffs: z.literal(true),
    no_hidden_verifier_in_authoring: z.literal(true),
    split_fixed_before_candidate_results: z.literal(true),
    private_confirm_separated: z.literal(true),
  })
  .strict()
  .readonly()
export type LeakageChecklist = z.infer<typeof LeakageChecklistSchema>

/**
 * Present only on a salt goppi generated. A draft or receipt without it holds a salt its spec
 * supplied, and keeps the digest it had before the field existed.
 */
const SplitSaltOriginFieldSchema = z.literal("csprng_generated").optional()

const EvalsetDraftValueSchema = z
  .object({
    schema: z.literal("goppi.evalset_draft.v1"),
    evalset: EvalsetSchema,
    private_confirm_digest: DigestSchema,
    split_salt_origin: SplitSaltOriginFieldSchema,
    content_digest: DigestSchema,
  })
  .strict()

export const EvalsetDraftSchema = EvalsetDraftValueSchema.readonly().superRefine(
  (draft, context) => {
    if (draft.content_digest !== calculateEvalsetDraftDigest(draft)) {
      context.addIssue({ code: "custom", message: "evalset draft digest does not match" })
    }
    if (
      draft.split_salt_origin !== undefined &&
      !Base64Salt32Schema.safeParse(draft.evalset.split_policy.salt).success
    ) {
      context.addIssue({ code: "custom", message: "a generated split salt is 32 base64 bytes" })
    }
  },
)
export type EvalsetDraft = z.infer<typeof EvalsetDraftSchema>

const EvalsetDraftInputSchema = EvalsetDraftValueSchema.omit({ content_digest: true }).readonly()

export const EvalsetApprovalInputSchema = z
  .object({
    draft_digest: DigestSchema,
    reviewer_id: z.string().trim().min(1).max(128),
    leakage_checklist: LeakageChecklistSchema,
    case_ids: z.array(z.string().min(1)).min(1).readonly(),
    decided_at: z.string().datetime(),
  })
  .strict()
  .readonly()
export type EvalsetApprovalInput = z.infer<typeof EvalsetApprovalInputSchema>

export const EvalsetApprovalReceiptSchema = z
  .object({
    schema: z.literal("goppi.evalset_approval_receipt.v1"),
    draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    decision: z.literal("approved"),
    reviewer_id: z.string().min(1).max(128),
    leakage_checklist: LeakageChecklistSchema,
    case_ids: z.array(z.string().min(1)).min(1).readonly(),
    decided_at: z.string().datetime(),
    assignment_digest: DigestSchema,
    split_salt_origin: SplitSaltOriginFieldSchema,
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((receipt, context) => {
    if (new Set(receipt.case_ids).size !== receipt.case_ids.length) {
      context.addIssue({ code: "custom", message: "approval receipt case IDs must be unique" })
    }
    if (receipt.content_digest !== calculateEvalsetApprovalReceiptDigest(receipt)) {
      context.addIssue({ code: "custom", message: "approval receipt digest does not match" })
    }
  })
export type EvalsetApprovalReceipt = z.infer<typeof EvalsetApprovalReceiptSchema>

export const EvalsetValidationSchema = z
  .object({
    schema: z.literal("goppi.evalset_validation.v1"),
    draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    private_confirm_digest: DigestSchema,
    partition: PartitionReceiptSchema,
    authoring: AuthoringViewSchema,
  })
  .strict()
  .readonly()
export type EvalsetValidation = z.infer<typeof EvalsetValidationSchema>

const EvalsetValidationInputSchema = z
  .object({
    draft: EvalsetDraftSchema,
    private_confirm_digest: DigestSchema,
    private_confirm_case_ids: z.array(z.string().min(1)).readonly(),
  })
  .strict()
  .readonly()

export function createEvalsetDraft(input: unknown): EvalsetDraft {
  const draft = EvalsetDraftInputSchema.parse(input)
  return EvalsetDraftSchema.parse({
    ...draft,
    content_digest: calculateEvalsetDraftDigest(draft),
  })
}

export function validateEvalsetDraft(input: unknown): EvalsetValidation {
  const parsed = EvalsetValidationInputSchema.parse(input)
  if (parsed.draft.private_confirm_digest !== parsed.private_confirm_digest) {
    throw new EvalsetWorkflowError("PRIVATE_CONFIRM_DIGEST_MISMATCH")
  }
  const confirmCaseIds = parsed.draft.evalset.cases
    .filter(
      (evalCase) => assignSplit(evalCase.case_id, parsed.draft.evalset.split_policy) === "confirm",
    )
    .map((evalCase) => evalCase.case_id)
  const exploreCaseIds = parsed.draft.evalset.cases
    .filter(
      (evalCase) => assignSplit(evalCase.case_id, parsed.draft.evalset.split_policy) === "explore",
    )
    .map((evalCase) => evalCase.case_id)
  if (confirmCaseIds.length === 0) {
    throw new EvalsetWorkflowError("CONFIRM_PARTITION_EMPTY")
  }
  if (exploreCaseIds.length === 0) {
    throw new EvalsetWorkflowError("EXPLORE_PARTITION_EMPTY")
  }
  if (!sameCaseIds(confirmCaseIds, parsed.private_confirm_case_ids)) {
    throw new EvalsetWorkflowError("PRIVATE_CONFIRM_CASES_MISMATCH")
  }
  const partition = partitionEvalset(parsed.draft.evalset)
  return EvalsetValidationSchema.parse({
    schema: "goppi.evalset_validation.v1",
    draft_digest: parsed.draft.content_digest,
    evalset_digest: parsed.draft.evalset.content_digest,
    private_confirm_digest: parsed.private_confirm_digest,
    partition: partition.receipt,
    authoring: createAuthoringView(parsed.draft.evalset),
  })
}

export function createEvalsetApprovalReceipt(
  draftInput: unknown,
  validationInput: unknown,
  approvalInput: unknown,
): EvalsetApprovalReceipt {
  const draft = EvalsetDraftSchema.parse(draftInput)
  const validation = EvalsetValidationSchema.parse(validationInput)
  const approval = EvalsetApprovalInputSchema.parse(approvalInput)
  if (
    approval.draft_digest !== draft.content_digest ||
    validation.draft_digest !== draft.content_digest
  ) {
    throw new EvalsetWorkflowError("STALE_DRAFT_DIGEST")
  }
  try {
    verifyPartitionReceipt(draft.evalset, validation.partition)
  } catch {
    throw new EvalsetWorkflowError("APPROVAL_INVALID")
  }
  if (
    validation.evalset_digest !== draft.evalset.content_digest ||
    validation.private_confirm_digest !== draft.private_confirm_digest ||
    canonicalJson(validation.authoring) !== canonicalJson(createAuthoringView(draft.evalset))
  ) {
    throw new EvalsetWorkflowError("APPROVAL_INVALID")
  }
  if (new Set(approval.case_ids).size !== approval.case_ids.length) {
    throw new EvalsetWorkflowError("DUPLICATE_CASE_ID")
  }
  if (
    !sameCaseIds(
      draft.evalset.cases.map((evalCase) => evalCase.case_id),
      approval.case_ids,
    )
  ) {
    throw new EvalsetWorkflowError("CASE_LIST_MISMATCH")
  }
  const withoutDigest = {
    schema: "goppi.evalset_approval_receipt.v1" as const,
    draft_digest: draft.content_digest,
    evalset_digest: draft.evalset.content_digest,
    decision: "approved" as const,
    reviewer_id: approval.reviewer_id,
    leakage_checklist: approval.leakage_checklist,
    case_ids: approval.case_ids,
    decided_at: approval.decided_at,
    assignment_digest: validation.partition.assignment_digest,
    ...(draft.split_salt_origin === undefined
      ? {}
      : { split_salt_origin: draft.split_salt_origin }),
  }
  return EvalsetApprovalReceiptSchema.parse({
    ...withoutDigest,
    content_digest: calculateEvalsetApprovalReceiptDigest(withoutDigest),
  })
}

export function calculateEvalsetDraftDigest(
  draft: Omit<EvalsetDraft, "content_digest"> | EvalsetDraft,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:evalset-draft-digest:v1",
    draft.schema,
    draft.evalset.content_digest,
    draft.private_confirm_digest,
    ...(draft.split_salt_origin === undefined
      ? []
      : ["split-salt-origin", draft.split_salt_origin]),
  ])
}

export function calculateEvalsetApprovalReceiptDigest(
  receipt: Omit<EvalsetApprovalReceipt, "content_digest"> | EvalsetApprovalReceipt,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:evalset-approval-receipt-digest:v1",
    receipt.schema,
    receipt.draft_digest,
    receipt.evalset_digest,
    receipt.decision,
    receipt.reviewer_id,
    JSON.stringify(receipt.leakage_checklist),
    ...receipt.case_ids,
    receipt.decided_at,
    receipt.assignment_digest,
    // The tag cannot pass for the trailing case ID and decided_at of an older receipt: a
    // schema-valid decided_at is a date-time, which "split-salt-origin" is not.
    ...(receipt.split_salt_origin === undefined
      ? []
      : ["split-salt-origin", receipt.split_salt_origin]),
  ])
}

function sameCaseIds(expected: readonly string[], actual: readonly string[]): boolean {
  return (
    expected.length === actual.length &&
    expected.every((caseId) => actual.includes(caseId)) &&
    new Set(actual).size === actual.length
  )
}
