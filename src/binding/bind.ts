import { ZodError } from "zod"
import { verifyPartitionReceipt } from "../evalset/split.js"
import { partitionForDevelopmentStage } from "../evalset/stage-partition.js"
import type { EvalCase, Evalset, PartitionReceipt } from "../evalset/types.js"
import { getTraceIdentities, verifyIdentity } from "./identity.js"
import { calculateTraceDigest } from "./trace-digest.js"
import {
  BindingFailureCode,
  BindingRequestSchema,
  type ExternalVerifierOutcome,
  VerifierBindingError,
  type VerifierEvidenceBundle,
  VerifierEvidenceBundleSchema,
} from "./types.js"
import { calculateVerifierEvidenceDigest } from "./verifier-evidence-digest.js"

export function bindVerifierOutcomes(input: unknown): VerifierEvidenceBundle {
  const request = parseBindingRequest(input)
  const receipt = parsePartitionReceipt(request)
  return bindParsedVerifierOutcomes(request, receipt)
}

function parseBindingRequest(input: unknown): ReturnType<typeof BindingRequestSchema.parse> {
  try {
    return BindingRequestSchema.parse(input)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new VerifierBindingError(
        onlyReceiptIssues(error)
          ? BindingFailureCode.invalidPartitionReceipt
          : BindingFailureCode.invalidInput,
        "verifier binding input failed contract validation",
        error,
      )
    }
    throw error
  }
}

function parsePartitionReceipt(
  request: ReturnType<typeof BindingRequestSchema.parse>,
): PartitionReceipt {
  try {
    return verifyPartitionReceipt(request.evalset, request.receipt)
  } catch (error) {
    if (error instanceof VerifierBindingError) {
      throw error
    }
    throw new VerifierBindingError(
      BindingFailureCode.invalidPartitionReceipt,
      "partition receipt verification failed",
      error,
    )
  }
}

function bindParsedVerifierOutcomes(
  request: ReturnType<typeof BindingRequestSchema.parse>,
  receipt: PartitionReceipt,
): VerifierEvidenceBundle {
  const traceDigest = calculateTraceDigest(request.trace)
  const traceByCase = getTraceIdentities(request.trace)
  verifyTraceCases(traceByCase, request.evalset)
  const outcomesByCase = indexOutcomes(request.outcomes, traceByCase)

  for (const [caseId, identity] of traceByCase) {
    const outcome = outcomesByCase.get(caseId)
    if (outcome === undefined) {
      throw new VerifierBindingError(
        BindingFailureCode.missingOutcomeCase,
        `missing verifier outcome for trace case ${caseId}`,
      )
    }
    const evalCase = findEvalCase(request.evalset, caseId)
    if (evalCase === undefined) {
      throw new VerifierBindingError(
        BindingFailureCode.foreignTraceCase,
        `foreign trace case ${caseId} is absent from the evalset`,
      )
    }
    verifyIdentity(identity, outcome)
    verifyProvenance(outcome, traceDigest, receipt)
    verifyPartition(outcome, receipt)
    verifyVerifier(outcome, evalCase)
  }

  const outcomes = orderOutcomes(request.evalset, outcomesByCase)
  const provenance = {
    schema: "goppi.verifier_evidence.v1" as const,
    trace_digest: traceDigest,
    evalset_digest: receipt.evalset_digest,
    split_policy_digest: receipt.split_policy_digest,
    assignment_digest: receipt.assignment_digest,
    outcomes,
  }
  return VerifierEvidenceBundleSchema.parse({
    ...provenance,
    content_digest: calculateVerifierEvidenceDigest(provenance),
  })
}

function onlyReceiptIssues(error: ZodError): boolean {
  return error.issues.length > 0 && error.issues.every((issue) => issue.path[0] === "receipt")
}

function verifyTraceCases(traceByCase: ReadonlyMap<string, unknown>, evalset: Evalset): void {
  for (const caseId of traceByCase.keys()) {
    if (findEvalCase(evalset, caseId) === undefined) {
      throw new VerifierBindingError(
        BindingFailureCode.foreignTraceCase,
        `foreign trace case ${caseId} is absent from the evalset`,
      )
    }
  }
}

function indexOutcomes(
  outcomes: readonly ExternalVerifierOutcome[],
  traceByCase: ReadonlyMap<string, unknown>,
): ReadonlyMap<string, ExternalVerifierOutcome> {
  const indexed = new Map<string, ExternalVerifierOutcome>()
  for (const outcome of outcomes) {
    if (indexed.has(outcome.case_id)) {
      throw new VerifierBindingError(
        BindingFailureCode.duplicateOutcomeCase,
        `duplicate verifier outcome for case ${outcome.case_id}`,
      )
    }
    if (!traceByCase.has(outcome.case_id)) {
      throw new VerifierBindingError(
        BindingFailureCode.foreignOutcomeCase,
        `foreign verifier outcome case ${outcome.case_id} is absent from the trace`,
      )
    }
    indexed.set(outcome.case_id, outcome)
  }
  return indexed
}

function verifyProvenance(
  outcome: ExternalVerifierOutcome,
  traceDigest: string,
  receipt: PartitionReceipt,
): void {
  if (
    outcome.trace_digest !== traceDigest ||
    outcome.evalset_digest !== receipt.evalset_digest ||
    outcome.split_policy_digest !== receipt.split_policy_digest ||
    outcome.assignment_digest !== receipt.assignment_digest
  ) {
    throw new VerifierBindingError(
      BindingFailureCode.provenanceMismatch,
      `verifier outcome provenance does not match case ${outcome.case_id}`,
    )
  }
}

function verifyPartition(outcome: ExternalVerifierOutcome, receipt: PartitionReceipt): void {
  const assignment = receipt.assignments.find((candidate) => candidate.case_id === outcome.case_id)
  if (assignment === undefined) {
    throw new VerifierBindingError(
      BindingFailureCode.foreignTraceCase,
      `trace case ${outcome.case_id} is absent from the partition receipt`,
    )
  }
  const requiredPartition = partitionForStage(outcome.split)
  if (assignment.split !== requiredPartition) {
    throw new VerifierBindingError(
      BindingFailureCode.partitionMismatch,
      `evaluation stage does not match partition for case ${outcome.case_id}`,
    )
  }
}

function partitionForStage(stage: ExternalVerifierOutcome["split"]): "explore" | "confirm" {
  if (stage === "sealed_test") {
    throw new VerifierBindingError(
      BindingFailureCode.sealedTestUnavailable,
      "sealed_test is unavailable for a development evalset",
    )
  }
  return partitionForDevelopmentStage(stage)
}

function verifyVerifier(outcome: ExternalVerifierOutcome, evalCase: EvalCase): void {
  if (
    evalCase.verifier.verifier_id !== outcome.verifier.verifier_id ||
    evalCase.verifier.verifier_digest !== outcome.verifier.verifier_digest
  ) {
    throw new VerifierBindingError(
      BindingFailureCode.verifierMismatch,
      `verifier identity does not match evalset case ${outcome.case_id}`,
    )
  }
  switch (outcome.outcome.kind) {
    case "binary":
    case "scalar":
      if (evalCase.verifier.outcome !== outcome.outcome.kind) {
        throw new VerifierBindingError(
          BindingFailureCode.outcomeKindMismatch,
          `outcome kind does not match evalset verifier for case ${outcome.case_id}`,
        )
      }
      return
    case "unknown":
    case "indeterminate":
      return
  }
}

function findEvalCase(evalset: Evalset, caseId: string): EvalCase | undefined {
  return evalset.cases.find((evalCase) => evalCase.case_id === caseId)
}

function orderOutcomes(
  evalset: Evalset,
  outcomesByCase: ReadonlyMap<string, ExternalVerifierOutcome>,
): readonly ExternalVerifierOutcome[] {
  const outcomes: ExternalVerifierOutcome[] = []
  for (const evalCase of evalset.cases) {
    const outcome = outcomesByCase.get(evalCase.case_id)
    if (outcome !== undefined) {
      outcomes.push(outcome)
    }
  }
  return outcomes
}
