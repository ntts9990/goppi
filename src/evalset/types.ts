import { z } from "zod"

import { AuthoredVerifierIdSchema } from "../case-inventory/authored-case.js"
import { DigestSchema } from "../contracts/common.js"
import {
  calculateAssignmentDigest,
  calculateEvalsetDigest,
  calculateSplitPolicyDigest,
} from "./digests.js"

export const VerifierIdSchema = AuthoredVerifierIdSchema

export const SplitNameSchema = z.enum(["explore", "confirm"])
export type SplitName = z.infer<typeof SplitNameSchema>

export const SplitPolicySchema = z
  .object({
    schema: z.literal("goppi.split_policy.v1"),
    algorithm: z.literal("sha256_threshold_v1"),
    salt: z.string().min(1),
    confirm_fraction: z.number().gt(0).lt(1),
  })
  .strict()
  .readonly()

export type SplitPolicy = z.infer<typeof SplitPolicySchema>

export const EvalCaseSchema = z
  .object({
    case_id: z.string().min(1),
    family: z.string().min(1),
    instruction: z.string().min(1),
    verifier: z
      .object({
        verifier_id: VerifierIdSchema,
        verifier_digest: DigestSchema,
        outcome: z.enum(["binary", "scalar"]),
        deterministic: z.literal(true),
      })
      .strict()
      .readonly(),
    budget: z
      .object({
        max_steps: z.number().int().positive(),
        max_tokens: z.number().int().positive(),
        max_cost_usd: z.number().nonnegative(),
        timeout_ms: z.number().int().positive(),
      })
      .strict()
      .readonly(),
    source: z
      .object({
        kind: z.enum(["git_pr", "manual", "synthetic"]),
        reference: z.string().min(1),
        content_digest: DigestSchema,
      })
      .strict()
      .readonly(),
    candidate_call_digest: DigestSchema.optional(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()

export type EvalCase = z.infer<typeof EvalCaseSchema>

export const EvalsetSchema = z
  .object({
    schema: z.literal("goppi.evalset.v1"),
    evalset_id: z.string().min(1),
    created_at: z.string().datetime(),
    purpose: z.literal("development"),
    classification: z.enum(["synthetic_fixture", "curated_development"]),
    reporting: z
      .object({ benchmark_claims: z.literal("prohibited") })
      .strict()
      .readonly(),
    split_policy: SplitPolicySchema,
    cases: z.array(EvalCaseSchema).min(2).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((evalset, context) => {
    const caseIds = evalset.cases.map((evalCase) => evalCase.case_id)
    if (new Set(caseIds).size !== caseIds.length) {
      context.addIssue({ code: "custom", message: "evalset case IDs must be unique" })
    }
    const syntheticCaseCount = evalset.cases.filter(
      (evalCase) => evalCase.source.kind === "synthetic",
    ).length
    const classificationMatchesCases =
      (evalset.classification === "synthetic_fixture" &&
        syntheticCaseCount === evalset.cases.length) ||
      (evalset.classification === "curated_development" && syntheticCaseCount === 0)
    if (!classificationMatchesCases) {
      context.addIssue({
        code: "custom",
        message: "evalset classification must match synthetic case provenance",
      })
    }
    if (evalset.content_digest !== calculateEvalsetDigest(evalset)) {
      context.addIssue({
        code: "custom",
        message: "evalset content digest does not match contents",
      })
    }
  })

export type Evalset = z.infer<typeof EvalsetSchema>

export const SplitAssignmentSchema = z
  .object({
    case_id: z.string().min(1),
    split: SplitNameSchema,
  })
  .strict()
  .readonly()

export type SplitAssignment = z.infer<typeof SplitAssignmentSchema>

export const PartitionReceiptSchema = z
  .object({
    schema: z.literal("goppi.evalset_partition.v1"),
    evalset_digest: DigestSchema,
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
    policy: SplitPolicySchema,
    assignments: z.array(SplitAssignmentSchema).min(2).readonly(),
    explore_case_ids: z.array(z.string().min(1)).min(1).readonly(),
    confirm_case_ids: z.array(z.string().min(1)).min(1).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((receipt, context) => {
    const assignedIds = receipt.assignments.map((assignment) => assignment.case_id)
    if (new Set(assignedIds).size !== assignedIds.length) {
      context.addIssue({ code: "custom", message: "split assignments must be unique" })
    }
    for (const assignment of receipt.assignments) {
      const listedIds =
        assignment.split === "explore" ? receipt.explore_case_ids : receipt.confirm_case_ids
      if (!listedIds.includes(assignment.case_id)) {
        context.addIssue({ code: "custom", message: "assignment and split lists must agree" })
      }
    }
    const listedIds = [...receipt.explore_case_ids, ...receipt.confirm_case_ids]
    if (new Set(listedIds).size !== listedIds.length || listedIds.length !== assignedIds.length) {
      context.addIssue({ code: "custom", message: "split lists must be complete and disjoint" })
    }
    const expectedExploreIds = receipt.assignments
      .filter((assignment) => assignment.split === "explore")
      .map((assignment) => assignment.case_id)
    const expectedConfirmIds = receipt.assignments
      .filter((assignment) => assignment.split === "confirm")
      .map((assignment) => assignment.case_id)
    if (
      !sameOrderedValues(receipt.explore_case_ids, expectedExploreIds) ||
      !sameOrderedValues(receipt.confirm_case_ids, expectedConfirmIds)
    ) {
      context.addIssue({ code: "custom", message: "split list order must match assignments" })
    }
    const expectedPolicyDigest = calculateSplitPolicyDigest(receipt.policy)
    if (receipt.split_policy_digest !== expectedPolicyDigest) {
      context.addIssue({ code: "custom", message: "split policy digest does not match policy" })
    }
    const expectedAssignmentDigest = calculateAssignmentDigest(
      receipt.evalset_digest,
      expectedPolicyDigest,
      receipt.assignments,
    )
    if (receipt.assignment_digest !== expectedAssignmentDigest) {
      context.addIssue({ code: "custom", message: "assignment digest does not match receipt" })
    }
  })

export type PartitionReceipt = z.infer<typeof PartitionReceiptSchema>

export const AuthoringViewSchema = z
  .object({
    schema: z.literal("goppi.authoring_view.v1"),
    evalset_digest: DigestSchema,
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
    cases: z.array(EvalCaseSchema).min(1).readonly(),
  })
  .strict()
  .readonly()

export type AuthoringView = z.infer<typeof AuthoringViewSchema>

function sameOrderedValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}
