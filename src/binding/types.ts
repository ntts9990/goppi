import { z } from "zod"

import { DigestSchema, HarnessManifestSchema } from "../contracts/common.js"
import { TraceReportStageSchema } from "../contracts/stage.js"
import { EvalTraceSchema } from "../contracts/trace.js"
import { EvalsetSchema, PartitionReceiptSchema, VerifierIdSchema } from "../evalset/types.js"
import { AgentAnswerDetailSchema, VerifierInfraDetailSchema } from "./outcome-detail.js"
import { calculateVerifierEvidenceDigest } from "./verifier-evidence-digest.js"

/** @deprecated Use TraceReportStageSchema from the contracts package. */
export const EvaluationStageSchema = TraceReportStageSchema

const VERIFIER_OUTCOME_DETAIL_LIMIT = 64

/**
 * Why an unresolved outcome is what it is, below its routing `reason`: a verifier reason goppi
 * documents, a fixed token standing in for one it does not, or an answer failure goppi establishes
 * itself (`no_answer`, `answer_byte_limit`, `answer_not_utf8`, `candidate_code_failed`). A short
 * token, never prose, so nothing a verifier wrote can reshape a record or table it lands in.
 * Optional and omitted when absent, so evidence sealed before it existed keeps its digest. The
 * schema below admits it only under a reason with a closed set of its own.
 */
export const VerifierOutcomeDetailSchema = z
  .string()
  .min(1)
  .max(VERIFIER_OUTCOME_DETAIL_LIMIT)
  .regex(/^[A-Za-z0-9_.:-]+$/u)

/** The only routing reasons a `detail` may stand under, each with its own closed set. */
const DETAIL_BY_REASON = new Map<string, z.ZodType<string>>([
  ["agent_answer", AgentAnswerDetailSchema],
  ["verifier_infra", VerifierInfraDetailSchema],
])

const VerifierOutcomeValueSchema = z
  .discriminatedUnion("kind", [
    z
      .object({ kind: z.literal("binary"), value: z.boolean() })
      .strict()
      .readonly(),
    z
      .object({ kind: z.literal("scalar"), value: z.number().finite() })
      .strict()
      .readonly(),
    z
      .object({
        kind: z.literal("unknown"),
        reason: z.string().min(1),
        detail: VerifierOutcomeDetailSchema.optional(),
      })
      .strict()
      .readonly(),
    z
      .object({
        kind: z.literal("indeterminate"),
        reason: z.string().min(1),
        detail: VerifierOutcomeDetailSchema.optional(),
      })
      .strict()
      .readonly(),
  ])
  .superRefine((value, context) => {
    // A detail explains its routing reason, so it is accepted only under a reason that has one and
    // only from that reason's closed set. Otherwise a record could show a detail that the sealed
    // disposition, which routes by the same pair, silently drops.
    if (value.kind !== "unknown" && value.kind !== "indeterminate") return
    if (value.detail === undefined) return
    if (DETAIL_BY_REASON.get(value.reason)?.safeParse(value.detail).success !== true) {
      context.addIssue({
        code: "custom",
        message: "an outcome detail must belong to its reason's closed set",
        path: ["detail"],
      })
    }
  })

export const ExternalVerifierOutcomeSchema = z
  .object({
    schema: z.literal("goppi.verifier_outcome.v1"),
    case_id: z.string().min(1),
    run_id: z.string().min(1),
    variant_id: z.string().min(1),
    split: TraceReportStageSchema,
    agent: z.object({ version: DigestSchema, manifest: HarnessManifestSchema }).strict().readonly(),
    config_hash: DigestSchema,
    verifier: z
      .object({ verifier_id: VerifierIdSchema, verifier_digest: DigestSchema })
      .strict()
      .readonly(),
    trace_digest: DigestSchema,
    evalset_digest: DigestSchema,
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
    outcome: VerifierOutcomeValueSchema,
  })
  .strict()
  .readonly()

export type ExternalVerifierOutcome = z.infer<typeof ExternalVerifierOutcomeSchema>

/**
 * Standalone evidence validates case uniqueness, while `bindVerifierOutcomes`
 * supplies the only authoritative order: the source evalset's case order.
 */
export const VerifierEvidenceBundleSchema = z
  .object({
    schema: z.literal("goppi.verifier_evidence.v1"),
    trace_digest: DigestSchema,
    evalset_digest: DigestSchema,
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
    outcomes: z.array(ExternalVerifierOutcomeSchema).min(1).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((bundle, context) => {
    const outcomeCaseIds = new Set<string>()
    if (bundle.content_digest !== calculateVerifierEvidenceDigest(bundle)) {
      context.addIssue({
        code: "custom",
        message: "evidence content digest does not match contents",
      })
    }
    for (const [index, outcome] of bundle.outcomes.entries()) {
      if (outcomeCaseIds.has(outcome.case_id)) {
        context.addIssue({
          code: "custom",
          message: "evidence outcomes must have unique case IDs",
          path: ["outcomes", index, "case_id"],
        })
      }
      outcomeCaseIds.add(outcome.case_id)
      if (
        outcome.trace_digest !== bundle.trace_digest ||
        outcome.evalset_digest !== bundle.evalset_digest ||
        outcome.split_policy_digest !== bundle.split_policy_digest ||
        outcome.assignment_digest !== bundle.assignment_digest
      ) {
        context.addIssue({
          code: "custom",
          message: "outcome provenance digest does not match evidence bundle",
          path: ["outcomes", index],
        })
      }
    }
  })

export type VerifierEvidenceBundle = z.infer<typeof VerifierEvidenceBundleSchema>

export const BindingRequestSchema = z
  .object({
    trace: EvalTraceSchema,
    evalset: EvalsetSchema,
    receipt: PartitionReceiptSchema,
    outcomes: z.array(ExternalVerifierOutcomeSchema).readonly(),
  })
  .strict()

export const BindingFailureCode = {
  invalidInput: "invalid_input",
  invalidPartitionReceipt: "invalid_partition_receipt",
  duplicateOutcomeCase: "duplicate_outcome_case",
  foreignOutcomeCase: "foreign_outcome_case",
  missingOutcomeCase: "missing_outcome_case",
  foreignTraceCase: "foreign_trace_case",
  identityMismatch: "identity_mismatch",
  verifierMismatch: "verifier_mismatch",
  outcomeKindMismatch: "outcome_kind_mismatch",
  traceIdentityInvalid: "trace_identity_invalid",
  provenanceMismatch: "provenance_mismatch",
  partitionMismatch: "partition_mismatch",
  sealedTestUnavailable: "sealed_test_unavailable",
} as const

export type BindingFailureCode = (typeof BindingFailureCode)[keyof typeof BindingFailureCode]

export class VerifierBindingError extends Error {
  readonly code: BindingFailureCode

  constructor(code: BindingFailureCode, message: string, cause?: unknown) {
    if (cause === undefined) {
      super(message)
    } else {
      super(message, { cause })
    }
    this.name = "VerifierBindingError"
    this.code = code
  }
}
