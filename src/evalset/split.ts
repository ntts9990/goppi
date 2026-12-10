import { createHash } from "node:crypto"

import { ZodError } from "zod"

import { calculateAssignmentDigest, calculateSplitPolicyDigest } from "./digests.js"
import {
  type AuthoringView,
  AuthoringViewSchema,
  type EvalCase,
  type Evalset,
  EvalsetSchema,
  type PartitionReceipt,
  PartitionReceiptSchema,
  type SplitAssignment,
  SplitAssignmentSchema,
  type SplitName,
  type SplitPolicy,
  SplitPolicySchema,
} from "./types.js"

const UINT64_SIZE = 2 ** 64

export const PartitionReceiptErrorCode = {
  invalid_evalset: "invalid_evalset",
  invalid_receipt: "invalid_receipt",
  invalid_partition: "invalid_partition",
  evalset_digest_mismatch: "evalset_digest_mismatch",
  split_policy_mismatch: "split_policy_mismatch",
  assignment_mismatch: "assignment_mismatch",
} as const

export type PartitionReceiptErrorCode =
  (typeof PartitionReceiptErrorCode)[keyof typeof PartitionReceiptErrorCode]

export type PartitionReceiptErrorContext = Readonly<{
  readonly expected?: string
  readonly actual?: string
}>

export class PartitionReceiptError extends Error {
  readonly code: PartitionReceiptErrorCode
  readonly context: PartitionReceiptErrorContext

  constructor(
    code: PartitionReceiptErrorCode,
    message: string,
    context: PartitionReceiptErrorContext = {},
    cause?: unknown,
  ) {
    if (cause === undefined) {
      super(message)
    } else {
      super(message, { cause })
    }
    this.name = "PartitionReceiptError"
    this.code = code
    this.context = context
  }
}

export type EvalsetPartition = Readonly<{
  explore: readonly EvalCase[]
  confirm: readonly EvalCase[]
  receipt: PartitionReceipt
}>

export function assignSplit(caseId: string, policyInput: SplitPolicy): SplitName {
  const policy = SplitPolicySchema.parse(policyInput)
  const digest = createHash("sha256").update(`${policy.salt}|${caseId}`, "utf8").digest()
  const value = Number(digest.readBigUInt64BE(0)) / UINT64_SIZE
  return value < policy.confirm_fraction ? "confirm" : "explore"
}

export function partitionEvalset(
  evalsetInput: unknown,
  declaredAssignments: readonly SplitAssignment[] = [],
): EvalsetPartition {
  const evalset = EvalsetSchema.parse(evalsetInput)
  const assignments = buildAssignments(evalset.cases, evalset.split_policy, declaredAssignments)
  const explore = casesForSplit(evalset.cases, assignments, "explore")
  const confirm = casesForSplit(evalset.cases, assignments, "confirm")
  const splitPolicyDigest = calculateSplitPolicyDigest(evalset.split_policy)
  const assignmentDigest = calculateAssignmentDigest(
    evalset.content_digest,
    splitPolicyDigest,
    assignments,
  )
  const receipt = PartitionReceiptSchema.parse({
    schema: "goppi.evalset_partition.v1",
    evalset_digest: evalset.content_digest,
    split_policy_digest: splitPolicyDigest,
    assignment_digest: assignmentDigest,
    policy: evalset.split_policy,
    assignments,
    explore_case_ids: explore.map((evalCase) => evalCase.case_id),
    confirm_case_ids: confirm.map((evalCase) => evalCase.case_id),
  })
  return { explore, confirm, receipt }
}

export function createAuthoringView(evalsetInput: unknown): AuthoringView {
  const partition = partitionEvalset(evalsetInput)
  return AuthoringViewSchema.parse({
    schema: "goppi.authoring_view.v1",
    evalset_digest: partition.receipt.evalset_digest,
    split_policy_digest: partition.receipt.split_policy_digest,
    assignment_digest: partition.receipt.assignment_digest,
    cases: partition.explore,
  })
}

export function getAuthoringCases(evalsetInput: unknown): readonly EvalCase[] {
  return createAuthoringView(evalsetInput).cases
}

export function verifyPartitionReceipt(
  evalsetInput: unknown,
  receiptInput: unknown,
): PartitionReceipt {
  const evalset = parseEvalsetForPartitionReceipt(evalsetInput)
  const receipt = parseReceiptForVerification(receiptInput)
  if (receipt.evalset_digest !== evalset.content_digest) {
    throw new PartitionReceiptError(
      PartitionReceiptErrorCode.evalset_digest_mismatch,
      "partition receipt evalset digest does not match evalset",
      { expected: evalset.content_digest, actual: receipt.evalset_digest },
    )
  }
  const expected = expectedReceiptForEvalset(evalset)
  if (receipt.split_policy_digest !== expected.split_policy_digest) {
    throw new PartitionReceiptError(
      PartitionReceiptErrorCode.split_policy_mismatch,
      "partition receipt split policy digest does not match evalset",
      { expected: expected.split_policy_digest, actual: receipt.split_policy_digest },
    )
  }
  if (receipt.assignment_digest !== expected.assignment_digest) {
    throw new PartitionReceiptError(
      PartitionReceiptErrorCode.assignment_mismatch,
      "partition receipt assignments do not match evalset",
      { expected: expected.assignment_digest, actual: receipt.assignment_digest },
    )
  }
  return receipt
}

function parseEvalsetForPartitionReceipt(evalsetInput: unknown): Evalset {
  try {
    return EvalsetSchema.parse(evalsetInput)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new PartitionReceiptError(
        PartitionReceiptErrorCode.invalid_evalset,
        error.message,
        {},
        error,
      )
    }
    throw error
  }
}

function parseReceiptForVerification(receiptInput: unknown): PartitionReceipt {
  try {
    return PartitionReceiptSchema.parse(receiptInput)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new PartitionReceiptError(
        PartitionReceiptErrorCode.invalid_receipt,
        error.message,
        {},
        error,
      )
    }
    throw error
  }
}

function expectedReceiptForEvalset(evalset: Evalset): PartitionReceipt {
  try {
    return partitionEvalset(evalset).receipt
  } catch (error) {
    if (error instanceof ZodError) {
      throw new PartitionReceiptError(
        PartitionReceiptErrorCode.invalid_partition,
        error.message,
        {},
        error,
      )
    }
    throw error
  }
}

function buildAssignments(
  cases: readonly EvalCase[],
  policy: SplitPolicy,
  declaredAssignments: readonly SplitAssignment[],
): readonly SplitAssignment[] {
  const expected = cases.map((evalCase) => ({
    case_id: evalCase.case_id,
    split: assignSplit(evalCase.case_id, policy),
  }))
  if (declaredAssignments.length === 0) {
    return expected
  }
  const declared = declaredAssignments.map((assignment) => SplitAssignmentSchema.parse(assignment))
  if (declared.length !== expected.length) {
    throw new Error("declared split assignments must cover every eval case")
  }
  for (const expectedAssignment of expected) {
    const matching = declared.find(
      (assignment) => assignment.case_id === expectedAssignment.case_id,
    )
    if (matching?.split !== expectedAssignment.split) {
      throw new Error(
        `declared split assignment does not match policy: ${expectedAssignment.case_id}`,
      )
    }
  }
  return expected
}

function casesForSplit(
  cases: readonly EvalCase[],
  assignments: readonly SplitAssignment[],
  split: SplitName,
): readonly EvalCase[] {
  const caseIds = new Set(
    assignments
      .filter((assignment) => assignment.split === split)
      .map((assignment) => assignment.case_id),
  )
  return cases.filter((evalCase) => caseIds.has(evalCase.case_id))
}
