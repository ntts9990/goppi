import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  OFFLINE_ASSESSMENT_DISPOSITION_ORDER,
  OFFLINE_ASSESSMENT_LIMITS,
  OfflineAssessmentCaseCountsSchema,
  OfflineAssessmentControlCountsSchema,
  type OfflineAssessmentDisposition,
  OfflineAssessmentDispositionSchema,
  OfflineAssessmentIdSchema,
  OfflineAssessmentProducerClaimSchema,
  OfflineAssessmentReasonCodeSchema,
  OfflineAssessmentResourcesSchema,
  OfflineAssessmentTerminalStatusSchema,
  validOfflineAssessmentPublicReason,
  validOfflineAssessmentTerminalSummary,
} from "./contracts.js"

export const OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER = OFFLINE_ASSESSMENT_DISPOSITION_ORDER

const COMPARISON_DIGEST_DOMAIN = "goppi:operator-answer-comparison-result:v1"
const POPULATION_CONTEXT_DIGEST_DOMAIN = "goppi:operator-answer-comparison-population-context:v1"
const EVALUATOR_CONTEXT_DIGEST_DOMAIN = "goppi:operator-answer-comparison-evaluator-context:v1"

const CaseIdSchema = z.string().min(1)
const CountSchema = z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases)
const DispositionOrderSchema = z.tuple([
  z.literal(OFFLINE_ASSESSMENT_DISPOSITION_ORDER[0]),
  z.literal(OFFLINE_ASSESSMENT_DISPOSITION_ORDER[1]),
  z.literal(OFFLINE_ASSESSMENT_DISPOSITION_ORDER[2]),
  z.literal(OFFLINE_ASSESSMENT_DISPOSITION_ORDER[3]),
  z.literal(OFFLINE_ASSESSMENT_DISPOSITION_ORDER[4]),
  z.literal(OFFLINE_ASSESSMENT_DISPOSITION_ORDER[5]),
  z.literal(OFFLINE_ASSESSMENT_DISPOSITION_ORDER[6]),
])

const ApprovedContextSchema = z
  .object({
    draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    approval_receipt_digest: DigestSchema,
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
  })
  .strict()
  .readonly()

const VerifierIdentitySchema = z
  .object({
    source_digest: DigestSchema,
    workspace_source_digest: DigestSchema,
    graph_digest: DigestSchema,
    materialization_binding_digest: DigestSchema,
    data_identity_digest: DigestSchema,
    executable_digest: DigestSchema,
    profile_identity_digest: DigestSchema,
  })
  .strict()
  .readonly()

const ControlDeclarationSchema = z
  .object({ case_id: CaseIdSchema, expected_binary: z.boolean() })
  .strict()
  .readonly()

const ComparisonCaseSchema = z
  .object({
    case_id: CaseIdSchema,
    disposition: OfflineAssessmentDispositionSchema,
    reason_code: OfflineAssessmentReasonCodeSchema,
  })
  .strict()
  .readonly()
  .refine(
    ({ disposition, reason_code }) => validOfflineAssessmentPublicReason(disposition, reason_code),
    "case disposition and reason mismatch",
  )

export const OperatorAnswerComparisonSourceSchema = z
  .object({
    assessment_id: OfflineAssessmentIdSchema,
    source_binding_digests: z
      .object({
        intent_content_digest: DigestSchema,
        public_projection_digest: DigestSchema,
      })
      .strict()
      .readonly(),
    producer_claim: OfflineAssessmentProducerClaimSchema,
    approved: ApprovedContextSchema,
    verifier_identity: VerifierIdentitySchema,
    resources: OfflineAssessmentResourcesSchema,
    verifier_controls: z.array(ControlDeclarationSchema).length(2).readonly(),
    subject_case_ids: z
      .array(CaseIdSchema)
      .min(1)
      .max(OFFLINE_ASSESSMENT_LIMITS.maxCases)
      .readonly(),
    terminal_status: OfflineAssessmentTerminalStatusSchema,
    controls: OfflineAssessmentControlCountsSchema,
    counts: OfflineAssessmentCaseCountsSchema,
    cases: z.array(ComparisonCaseSchema).min(1).max(OFFLINE_ASSESSMENT_LIMITS.maxCases).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((source, context) => {
    const controls = source.verifier_controls
    const first = controls[0]
    const second = controls[1]
    if (
      first === undefined ||
      second === undefined ||
      first.expected_binary === second.expected_binary
    )
      context.addIssue({ code: "custom", path: ["verifier_controls"], message: "invalid controls" })
    if (
      source.subject_case_ids.length !== source.cases.length ||
      source.subject_case_ids.some((caseId, index) => caseId !== source.cases[index]?.case_id) ||
      new Set(source.subject_case_ids).size !== source.subject_case_ids.length
    )
      context.addIssue({
        code: "custom",
        path: ["subject_case_ids"],
        message: "subject inventory mismatch",
      })
    if (!validOfflineAssessmentTerminalSummary(source))
      context.addIssue({ code: "custom", message: "terminal summary mismatch" })
  })
export type OperatorAnswerComparisonSource = z.infer<typeof OperatorAnswerComparisonSourceSchema>

const ProducerClaimRelationSchema = z.enum([
  "operator_declared_same",
  "operator_declared_different",
])
const DiagnosticReasonSchema = z.enum(["control_qualification_failed", "terminal_not_complete"])
const MismatchReasonSchema = z.enum([
  "same_assessment",
  "approved_context_mismatch",
  "subject_order_mismatch",
  "control_declaration_mismatch",
  "verifier_identity_mismatch",
  "resource_mismatch",
])
const DIAGNOSTIC_REASON_ORDER = DiagnosticReasonSchema.options
const MISMATCH_REASON_ORDER = MismatchReasonSchema.options

const CaseOutcomeSchema = z
  .object({
    disposition: OfflineAssessmentDispositionSchema,
    reason_code: OfflineAssessmentReasonCodeSchema,
  })
  .strict()
  .readonly()
  .refine(
    ({ disposition, reason_code }) => validOfflineAssessmentPublicReason(disposition, reason_code),
    "case disposition and reason mismatch",
  )

const ComparisonCaseRowSchema = z
  .object({
    case_id: CaseIdSchema,
    baseline: CaseOutcomeSchema,
    candidate: CaseOutcomeSchema,
  })
  .strict()
  .readonly()

const MatrixRowSchema = z.tuple([
  CountSchema,
  CountSchema,
  CountSchema,
  CountSchema,
  CountSchema,
  CountSchema,
  CountSchema,
])
const TransitionMatrixSchema = z.tuple([
  MatrixRowSchema,
  MatrixRowSchema,
  MatrixRowSchema,
  MatrixRowSchema,
  MatrixRowSchema,
  MatrixRowSchema,
  MatrixRowSchema,
])
const MarginalSchema = MatrixRowSchema
const BinaryCellsSchema = z
  .object({
    one_to_one: CountSchema,
    one_to_zero: CountSchema,
    zero_to_one: CountSchema,
    zero_to_zero: CountSchema,
  })
  .strict()
  .readonly()

const AuthorityShape = {
  comparison_scope: z.literal("authenticated_local_descriptive"),
  effect_status: z.literal("not_measured"),
  paired_effect_available: z.literal(false),
  source_local_authentication_checked: z.literal(true),
  producer_execution_authenticated: z.literal(false),
  control_expectations_authenticated: z.literal(false),
  independent_provenance_established: z.literal(false),
  external_generation_conditions_verified: z.literal(false),
  control_answer_byte_equivalence_verified: z.literal(false),
  human_review: z.literal("required"),
  merge_authorized: z.literal(false),
  revert_authorized: z.literal(false),
} as const

const CommonResultShape = {
  schema: z.literal("goppi.operator_answer_comparison_result.v1"),
  baseline_assessment_id: OfflineAssessmentIdSchema,
  candidate_assessment_id: OfflineAssessmentIdSchema,
  baseline_terminal_status: OfflineAssessmentTerminalStatusSchema,
  candidate_terminal_status: OfflineAssessmentTerminalStatusSchema,
  producer_claim_relation: ProducerClaimRelationSchema,
  disposition_order: DispositionOrderSchema,
  ...AuthorityShape,
} as const

const EligiblePayloadSchema = z
  .object({
    ...CommonResultShape,
    comparison_state: z.literal("eligible_descriptive"),
    effect_reason: z.literal("analysis_policy_not_applied"),
    diagnostic_reasons: z.tuple([]),
    mismatch_reasons: z.tuple([]),
    subject_case_denominator: CountSchema.refine((value) => value > 0),
    population_context_digest: DigestSchema,
    evaluator_context_digest: DigestSchema,
    case_rows: z
      .array(ComparisonCaseRowSchema)
      .min(1)
      .max(OFFLINE_ASSESSMENT_LIMITS.maxCases)
      .readonly(),
    transition_matrix: TransitionMatrixSchema,
    baseline_marginals: MarginalSchema,
    candidate_marginals: MarginalSchema,
    complete_pair_denominator: CountSchema,
    binary_cells: BinaryCellsSchema,
  })
  .strict()
  .readonly()
  .superRefine(validateAlignedResult)

const DiagnosticPayloadSchema = z
  .object({
    ...CommonResultShape,
    comparison_state: z.literal("diagnostic_only"),
    effect_reason: z.literal("source_terminal_or_controls_not_qualified"),
    diagnostic_reasons: z
      .array(DiagnosticReasonSchema)
      .min(1)
      .max(DIAGNOSTIC_REASON_ORDER.length)
      .readonly()
      .refine((reasons) => orderedUnique(reasons, DIAGNOSTIC_REASON_ORDER)),
    mismatch_reasons: z.tuple([]),
    subject_case_denominator: CountSchema.refine((value) => value > 0),
    population_context_digest: DigestSchema,
    evaluator_context_digest: DigestSchema,
    case_rows: z
      .array(ComparisonCaseRowSchema)
      .min(1)
      .max(OFFLINE_ASSESSMENT_LIMITS.maxCases)
      .readonly(),
    transition_matrix: TransitionMatrixSchema,
    baseline_marginals: MarginalSchema,
    candidate_marginals: MarginalSchema,
    complete_pair_denominator: z.null(),
    binary_cells: z.null(),
  })
  .strict()
  .readonly()
  .superRefine(validateAlignedResult)

const NotComparablePayloadSchema = z
  .object({
    ...CommonResultShape,
    comparison_state: z.literal("not_comparable"),
    effect_reason: z.literal("source_context_mismatch"),
    diagnostic_reasons: z.tuple([]),
    mismatch_reasons: z
      .array(MismatchReasonSchema)
      .min(1)
      .max(MISMATCH_REASON_ORDER.length)
      .readonly()
      .refine((reasons) => orderedUnique(reasons, MISMATCH_REASON_ORDER)),
    subject_case_denominator: z.null(),
    population_context_digest: z.null(),
    evaluator_context_digest: z.null(),
    case_rows: z.null(),
    transition_matrix: z.null(),
    baseline_marginals: z.null(),
    candidate_marginals: z.null(),
    complete_pair_denominator: z.null(),
    binary_cells: z.null(),
  })
  .strict()
  .readonly()

const OperatorAnswerComparisonPayloadSchema = z.discriminatedUnion("comparison_state", [
  EligiblePayloadSchema,
  DiagnosticPayloadSchema,
  NotComparablePayloadSchema,
])

export const OperatorAnswerComparisonResultSchema = z
  .discriminatedUnion("comparison_state", [
    EligiblePayloadSchema.unwrap().extend({ comparison_digest: DigestSchema }).strict().readonly(),
    DiagnosticPayloadSchema.unwrap()
      .extend({ comparison_digest: DigestSchema })
      .strict()
      .readonly(),
    NotComparablePayloadSchema.unwrap()
      .extend({ comparison_digest: DigestSchema })
      .strict()
      .readonly(),
  ])
  .superRefine((result, context) => {
    const { comparison_digest: digest, ...payload } = result
    const expected = calculateOperatorAnswerComparisonDigest(payload)
    if (digest !== expected)
      context.addIssue({ code: "custom", path: ["comparison_digest"], message: "digest mismatch" })
    const parsed = OperatorAnswerComparisonPayloadSchema.safeParse(payload)
    if (!parsed.success)
      context.addIssue({ code: "custom", message: "comparison payload mismatch" })
  })
export type OperatorAnswerComparisonResult = z.infer<typeof OperatorAnswerComparisonResultSchema>

const AuthorityOmit = {
  comparison_scope: true,
  effect_status: true,
  paired_effect_available: true,
  source_local_authentication_checked: true,
  producer_execution_authenticated: true,
  control_expectations_authenticated: true,
  independent_provenance_established: true,
  external_generation_conditions_verified: true,
  control_answer_byte_equivalence_verified: true,
  human_review: true,
  merge_authorized: true,
  revert_authorized: true,
} as const

const EligibleCoreSchema = EligiblePayloadSchema.unwrap().omit(AuthorityOmit).strict().readonly()
const DiagnosticCoreSchema = DiagnosticPayloadSchema.unwrap()
  .omit(AuthorityOmit)
  .strict()
  .readonly()
const NotComparableCoreSchema = NotComparablePayloadSchema.unwrap()
  .omit(AuthorityOmit)
  .strict()
  .readonly()
export type OperatorAnswerComparisonCore =
  | z.infer<typeof EligibleCoreSchema>
  | z.infer<typeof DiagnosticCoreSchema>
  | z.infer<typeof NotComparableCoreSchema>

export function compareOperatorAnswerAssessments(
  input: Readonly<{
    baseline: OperatorAnswerComparisonSource
    candidate: OperatorAnswerComparisonSource
  }>,
): OperatorAnswerComparisonCore {
  const baseline = OperatorAnswerComparisonSourceSchema.parse(input.baseline)
  const candidate = OperatorAnswerComparisonSourceSchema.parse(input.candidate)
  const mismatchReasons = comparisonMismatches(baseline, candidate)
  const common = commonResult(baseline, candidate)

  if (mismatchReasons.length > 0)
    return NotComparableCoreSchema.parse({
      ...common,
      comparison_state: "not_comparable",
      effect_reason: "source_context_mismatch",
      diagnostic_reasons: [],
      mismatch_reasons: mismatchReasons,
      subject_case_denominator: null,
      population_context_digest: null,
      evaluator_context_digest: null,
      case_rows: null,
      transition_matrix: null,
      baseline_marginals: null,
      candidate_marginals: null,
      complete_pair_denominator: null,
      binary_cells: null,
    })

  const aligned = alignedCounts(baseline, candidate)
  const diagnosticReasons = diagnosticReasonsFor(baseline, candidate)
  const contexts = contextDigests(baseline)
  if (diagnosticReasons.length > 0)
    return DiagnosticCoreSchema.parse({
      ...common,
      ...contexts,
      ...aligned,
      comparison_state: "diagnostic_only",
      effect_reason: "source_terminal_or_controls_not_qualified",
      diagnostic_reasons: diagnosticReasons,
      mismatch_reasons: [],
      complete_pair_denominator: null,
      binary_cells: null,
    })

  return EligibleCoreSchema.parse({
    ...common,
    ...contexts,
    ...aligned,
    comparison_state: "eligible_descriptive",
    effect_reason: "analysis_policy_not_applied",
    diagnostic_reasons: [],
    mismatch_reasons: [],
    complete_pair_denominator: binaryPairCount(aligned.case_rows),
    binary_cells: binaryCells(aligned.case_rows),
  })
}

function commonResult(
  baseline: OperatorAnswerComparisonSource,
  candidate: OperatorAnswerComparisonSource,
) {
  return Object.freeze({
    schema: "goppi.operator_answer_comparison_result.v1" as const,
    baseline_assessment_id: baseline.assessment_id,
    candidate_assessment_id: candidate.assessment_id,
    baseline_terminal_status: baseline.terminal_status,
    candidate_terminal_status: candidate.terminal_status,
    producer_claim_relation: (canonicalJson(baseline.producer_claim) ===
    canonicalJson(candidate.producer_claim)
      ? "operator_declared_same"
      : "operator_declared_different") as z.infer<typeof ProducerClaimRelationSchema>,
    disposition_order: OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER,
  })
}

function comparisonMismatches(
  baseline: OperatorAnswerComparisonSource,
  candidate: OperatorAnswerComparisonSource,
): readonly z.infer<typeof MismatchReasonSchema>[] {
  const reasons: z.infer<typeof MismatchReasonSchema>[] = []
  if (baseline.assessment_id === candidate.assessment_id) reasons.push("same_assessment")
  if (canonicalJson(baseline.approved) !== canonicalJson(candidate.approved))
    reasons.push("approved_context_mismatch")
  if (canonicalJson(baseline.subject_case_ids) !== canonicalJson(candidate.subject_case_ids))
    reasons.push("subject_order_mismatch")
  if (canonicalJson(baseline.verifier_controls) !== canonicalJson(candidate.verifier_controls))
    reasons.push("control_declaration_mismatch")
  if (canonicalJson(baseline.verifier_identity) !== canonicalJson(candidate.verifier_identity))
    reasons.push("verifier_identity_mismatch")
  if (canonicalJson(baseline.resources) !== canonicalJson(candidate.resources))
    reasons.push("resource_mismatch")
  return Object.freeze(reasons)
}

function diagnosticReasonsFor(
  baseline: OperatorAnswerComparisonSource,
  candidate: OperatorAnswerComparisonSource,
): readonly z.infer<typeof DiagnosticReasonSchema>[] {
  const reasons: z.infer<typeof DiagnosticReasonSchema>[] = []
  if (!controlsQualified(baseline) || !controlsQualified(candidate))
    reasons.push("control_qualification_failed")
  if (baseline.terminal_status !== "complete" || candidate.terminal_status !== "complete")
    reasons.push("terminal_not_complete")
  return Object.freeze(reasons)
}

function controlsQualified(source: OperatorAnswerComparisonSource): boolean {
  return (
    source.controls.controls_matched === 2 &&
    source.controls.controls_mismatched === 0 &&
    source.controls.controls_operational === 0 &&
    source.controls.controls_unstarted === 0
  )
}

function alignedCounts(
  baseline: OperatorAnswerComparisonSource,
  candidate: OperatorAnswerComparisonSource,
) {
  const caseRows = Object.freeze(
    baseline.cases.map((baselineCase, index) => {
      const candidateCase = candidate.cases[index]
      if (candidateCase === undefined) throw new TypeError("candidate case inventory mismatch")
      return Object.freeze({
        case_id: baselineCase.case_id,
        baseline: Object.freeze({
          disposition: baselineCase.disposition,
          reason_code: baselineCase.reason_code,
        }),
        candidate: Object.freeze({
          disposition: candidateCase.disposition,
          reason_code: candidateCase.reason_code,
        }),
      })
    }),
  )
  const matrix = emptyMatrix()
  for (const row of caseRows) {
    const baselineIndex = dispositionIndex(row.baseline.disposition)
    const candidateIndex = dispositionIndex(row.candidate.disposition)
    const matrixRow = matrix[baselineIndex]
    if (matrixRow === undefined) throw new TypeError("baseline disposition outside fixed order")
    matrixRow[candidateIndex] = (matrixRow[candidateIndex] ?? 0) + 1
  }
  return Object.freeze({
    subject_case_denominator: caseRows.length,
    case_rows: caseRows,
    transition_matrix: matrix,
    baseline_marginals: Object.freeze(matrix.map((row) => sum(row))),
    candidate_marginals: Object.freeze(
      OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER.map((_, column) =>
        sum(matrix.map((row) => row[column] ?? 0)),
      ),
    ),
  })
}

function contextDigests(source: OperatorAnswerComparisonSource) {
  return Object.freeze({
    population_context_digest: calculateLengthPrefixedSha256([
      POPULATION_CONTEXT_DIGEST_DOMAIN,
      canonicalJson({ approved: source.approved, subject_case_ids: source.subject_case_ids }),
    ]),
    evaluator_context_digest: calculateLengthPrefixedSha256([
      EVALUATOR_CONTEXT_DIGEST_DOMAIN,
      canonicalJson({
        evalset_digest: source.approved.evalset_digest,
        verifier_identity: source.verifier_identity,
        resources: source.resources,
        verifier_controls: source.verifier_controls,
      }),
    ]),
  })
}

function binaryCells(rows: readonly z.infer<typeof ComparisonCaseRowSchema>[]) {
  const cells = { one_to_one: 0, one_to_zero: 0, zero_to_one: 0, zero_to_zero: 0 }
  for (const row of rows) {
    const baseline = binaryValue(row.baseline.disposition)
    const candidate = binaryValue(row.candidate.disposition)
    if (baseline === null || candidate === null) continue
    if (baseline && candidate) cells.one_to_one += 1
    else if (baseline) cells.one_to_zero += 1
    else if (candidate) cells.zero_to_one += 1
    else cells.zero_to_zero += 1
  }
  return Object.freeze(cells)
}

function binaryPairCount(rows: readonly z.infer<typeof ComparisonCaseRowSchema>[]): number {
  return rows.filter(
    (row) =>
      binaryValue(row.baseline.disposition) !== null &&
      binaryValue(row.candidate.disposition) !== null,
  ).length
}

function binaryValue(disposition: OfflineAssessmentDisposition): boolean | null {
  if (disposition === "verifier_binary_true") return true
  if (disposition === "verifier_binary_false") return false
  return null
}

function validateAlignedResult(
  result: Readonly<{
    subject_case_denominator: number
    case_rows: readonly z.infer<typeof ComparisonCaseRowSchema>[]
    transition_matrix: readonly (readonly number[])[]
    baseline_marginals: readonly number[]
    candidate_marginals: readonly number[]
    complete_pair_denominator: number | null
    binary_cells: z.infer<typeof BinaryCellsSchema> | null
  }>,
  context: z.RefinementCtx,
): void {
  const calculated = alignedCountsFromRows(result.case_rows)
  if (
    result.subject_case_denominator !== result.case_rows.length ||
    new Set(result.case_rows.map(({ case_id }) => case_id)).size !== result.case_rows.length ||
    canonicalJson(result.transition_matrix) !== canonicalJson(calculated.transition_matrix) ||
    canonicalJson(result.baseline_marginals) !== canonicalJson(calculated.baseline_marginals) ||
    canonicalJson(result.candidate_marginals) !== canonicalJson(calculated.candidate_marginals)
  )
    context.addIssue({ code: "custom", message: "aligned comparison counts mismatch" })
  if (
    result.binary_cells !== null &&
    (canonicalJson(result.binary_cells) !== canonicalJson(binaryCells(result.case_rows)) ||
      result.complete_pair_denominator !== binaryPairCount(result.case_rows))
  )
    context.addIssue({ code: "custom", message: "binary comparison counts mismatch" })
}

function alignedCountsFromRows(rows: readonly z.infer<typeof ComparisonCaseRowSchema>[]) {
  const matrix = emptyMatrix()
  for (const row of rows) {
    const matrixRow = matrix[dispositionIndex(row.baseline.disposition)]
    if (matrixRow === undefined) throw new TypeError("baseline disposition outside fixed order")
    const column = dispositionIndex(row.candidate.disposition)
    matrixRow[column] = (matrixRow[column] ?? 0) + 1
  }
  return {
    transition_matrix: matrix,
    baseline_marginals: matrix.map((row) => sum(row)),
    candidate_marginals: OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER.map((_, column) =>
      sum(matrix.map((row) => row[column] ?? 0)),
    ),
  }
}

function emptyMatrix(): number[][] {
  return Array.from({ length: OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER.length }, () =>
    Array<number>(OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER.length).fill(0),
  )
}

function dispositionIndex(disposition: OfflineAssessmentDisposition): number {
  return OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER.indexOf(disposition)
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

function orderedUnique<T extends string>(values: readonly T[], order: readonly T[]): boolean {
  return (
    new Set(values).size === values.length &&
    values.every(
      (value, index) =>
        order.indexOf(value) > order.indexOf(values[index - 1] ?? value) || index === 0,
    )
  )
}

export function calculateOperatorAnswerComparisonDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256([COMPARISON_DIGEST_DOMAIN, canonicalJson(payload)])
}
