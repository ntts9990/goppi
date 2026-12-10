import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { type ApprovedEvalsetBundle, loadApprovedEvalset } from "../../evalset/storage.js"
import type { BaselineDiscoveryPreparation } from "./contracts.js"

const ScopeCaseSchema = z
  .object({
    case_id: z.string().min(1),
    family: z.string().min(1),
    source_kind: z.enum(["git_pr", "manual", "synthetic"]),
    case_content_digest: DigestSchema,
    verifier_id: z.string().min(1),
    verifier_digest: DigestSchema,
    verifier_outcome: z.enum(["binary", "scalar"]),
  })
  .strict()
  .readonly()

const ScopePayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_case_exchange.scope.v1"),
    approved: z
      .object({
        draft_digest: DigestSchema,
        evalset_digest: DigestSchema,
        approval_receipt_digest: DigestSchema,
        split_policy_digest: DigestSchema,
        assignment_digest: DigestSchema,
        classification: z.enum(["synthetic_fixture", "curated_development"]),
      })
      .strict()
      .readonly(),
    selection: z
      .object({
        split: z.literal("explore"),
        case_ids: z.array(z.string().min(1)).min(1).max(200).readonly(),
      })
      .strict()
      .readonly(),
    cases: z.array(ScopeCaseSchema).min(1).max(200).readonly(),
    exclusions: z
      .object({
        benchmark_claims: z.literal("prohibited"),
        private_truth_included: z.literal(false),
        confirm_case_metadata_included: z.literal(false),
        instructions_included: z.literal(false),
        source_references_included: z.literal(false),
        reviewer_details_included: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export const BaselineCaseExchangeScopeSchema = ScopePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((scope, context) => {
    const { content_digest: _contentDigest, ...payload } = scope
    if (scope.content_digest !== calculateBaselineCaseExchangeScopeDigest(payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
    const selected = scope.selection.case_ids
    if (
      selected.length !== scope.cases.length ||
      new Set(selected).size !== selected.length ||
      scope.cases.some((item, index) => item.case_id !== selected[index])
    ) {
      context.addIssue({ code: "custom", path: ["cases"], message: "selection mismatch" })
    }
  })

export type BaselineCaseExchangeScope = z.infer<typeof BaselineCaseExchangeScopeSchema>

export class BaselineCaseExchangeScopeError extends Error {
  readonly code = "BASELINE_EXCHANGE_SCOPE_INVALID"

  constructor(options?: ErrorOptions) {
    super("BASELINE_EXCHANGE_SCOPE_INVALID", options)
    this.name = "BaselineCaseExchangeScopeError"
  }
}

export async function createBaselineCaseExchangeScope(
  projectRoot: string,
  preparation: BaselineDiscoveryPreparation,
): Promise<BaselineCaseExchangeScope> {
  return (await readBaselineCaseExchangeScope(projectRoot, preparation)).scope
}

/**
 * Reads the approved evaluation set once and returns it beside the scope projected from it, so an
 * export can describe that same evaluation set before it publishes anything.
 */
export async function readBaselineCaseExchangeScope(
  projectRoot: string,
  preparation: BaselineDiscoveryPreparation,
): Promise<Readonly<{ approved: ApprovedEvalsetBundle; scope: BaselineCaseExchangeScope }>> {
  try {
    const approved = await loadApprovedEvalset(
      `${projectRoot}/goppi.project.json`,
      preparation.approved.draft_digest,
      { maxBytes: 16 * 1_024 * 1_024, budget: { remainingBytes: 32 * 1_024 * 1_024 } },
    )
    const selected = preparation.approved.explore_case_ids
    if (
      preparation.approved.evalset_digest !== approved.evalset.content_digest ||
      preparation.approved.approval_receipt_digest !== approved.receipt.content_digest ||
      preparation.approved.assignment_digest !== approved.partition.assignment_digest ||
      !sameOrdered(selected, approved.partition.explore_case_ids)
    ) {
      throw new BaselineCaseExchangeScopeError()
    }
    const byId = new Map(approved.evalset.cases.map((item) => [item.case_id, item]))
    const cases = selected.map((caseId) => {
      const item = byId.get(caseId)
      if (item === undefined) throw new BaselineCaseExchangeScopeError()
      return {
        case_id: item.case_id,
        family: item.family,
        source_kind: item.source.kind,
        case_content_digest: item.content_digest,
        verifier_id: item.verifier.verifier_id,
        verifier_digest: item.verifier.verifier_digest,
        verifier_outcome: item.verifier.outcome,
      }
    })
    const payload = ScopePayloadSchema.parse({
      schema: "goppi.baseline_case_exchange.scope.v1",
      approved: {
        draft_digest: preparation.approved.draft_digest,
        evalset_digest: approved.evalset.content_digest,
        approval_receipt_digest: approved.receipt.content_digest,
        split_policy_digest: approved.partition.split_policy_digest,
        assignment_digest: approved.partition.assignment_digest,
        classification: approved.evalset.classification,
      },
      selection: { split: "explore", case_ids: selected },
      cases,
      exclusions: {
        benchmark_claims: "prohibited",
        private_truth_included: false,
        confirm_case_metadata_included: false,
        instructions_included: false,
        source_references_included: false,
        reviewer_details_included: false,
      },
    })
    const scope = BaselineCaseExchangeScopeSchema.parse({
      ...payload,
      content_digest: calculateBaselineCaseExchangeScopeDigest(payload),
    })
    return { approved, scope }
  } catch (cause) {
    if (cause instanceof BaselineCaseExchangeScopeError) throw cause
    throw new BaselineCaseExchangeScopeError({ cause })
  }
}

function calculateBaselineCaseExchangeScopeDigest(
  payload: z.infer<typeof ScopePayloadSchema>,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:baseline-case-exchange-scope:v1",
    canonicalJson(payload),
  ])
}

function sameOrdered(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}
