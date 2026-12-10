import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"

type SplitPolicyValue = Readonly<{
  schema: string
  algorithm: string
  salt: string
  confirm_fraction: number
}>

type SplitAssignmentValue = Readonly<{
  case_id: string
  split: string
}>

type EvalCaseValue = Readonly<{
  case_id: string
  family: string
  instruction: string
  verifier: Readonly<{
    verifier_id: string
    verifier_digest: string
    outcome: string
    deterministic: boolean
  }>
  budget: Readonly<{
    max_steps: number
    max_tokens: number
    max_cost_usd: number
    timeout_ms: number
  }>
  source: Readonly<{
    kind: string
    reference: string
    content_digest: string
  }>
  candidate_call_digest?: string | undefined
  content_digest: string
}>

type EvalsetValue = Readonly<{
  schema: string
  evalset_id: string
  created_at: string
  purpose: string
  classification: string
  reporting: Readonly<{ benchmark_claims: string }>
  split_policy: SplitPolicyValue
  cases: readonly EvalCaseValue[]
}>

export function calculateSplitPolicyDigest(policy: SplitPolicyValue): string {
  return calculateLengthPrefixedSha256([
    "goppi:split-policy-digest:v1",
    policy.schema,
    policy.algorithm,
    policy.salt,
    String(policy.confirm_fraction),
  ])
}

export function calculateAssignmentDigest(
  evalsetDigest: string,
  splitPolicyDigest: string,
  assignments: readonly SplitAssignmentValue[],
): string {
  return calculateLengthPrefixedSha256([
    "goppi:assignment-digest:v1",
    evalsetDigest,
    splitPolicyDigest,
    ...assignments.map(({ case_id: caseId, split }) => `${caseId}:${split}`),
  ])
}

export function calculateEvalsetDigest(evalset: EvalsetValue): string {
  return calculateLengthPrefixedSha256([
    "goppi:evalset-digest:v1",
    evalset.schema,
    evalset.evalset_id,
    evalset.created_at,
    evalset.purpose,
    evalset.classification,
    evalset.reporting.benchmark_claims,
    calculateSplitPolicyDigest(evalset.split_policy),
    ...evalset.cases.flatMap(caseDigestParts),
  ])
}

function caseDigestParts(evalCase: EvalCaseValue): readonly string[] {
  return [
    "case",
    evalCase.case_id,
    evalCase.family,
    evalCase.instruction,
    evalCase.verifier.verifier_id,
    evalCase.verifier.verifier_digest,
    evalCase.verifier.outcome,
    String(evalCase.verifier.deterministic),
    String(evalCase.budget.max_steps),
    String(evalCase.budget.max_tokens),
    String(evalCase.budget.max_cost_usd),
    String(evalCase.budget.timeout_ms),
    evalCase.source.kind,
    evalCase.source.reference,
    evalCase.source.content_digest,
    ...(evalCase.candidate_call_digest === undefined
      ? []
      : ["candidate-call", evalCase.candidate_call_digest]),
    evalCase.content_digest,
  ]
}
