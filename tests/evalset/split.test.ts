import { describe, expect, it } from "vitest"
import {
  getAuthoringCases,
  PartitionReceiptError,
  PartitionReceiptErrorCode,
} from "../../src/evalset/split.js"
import {
  assignSplit,
  calculateAssignmentDigest,
  calculateEvalsetDigest,
  calculateSplitPolicyDigest,
  PartitionReceiptSchema,
  partitionEvalset,
  SplitPolicySchema,
  verifyPartitionReceipt,
} from "../../src/index.js"
import { CASE_IDS, createEvalset, DIGEST_B } from "./fixtures.js"

describe("assignSplit", () => {
  it("matches the existing cross-language golden assignments", () => {
    const policy = SplitPolicySchema.parse(createEvalset().split_policy)
    const assignments = Object.fromEntries(
      CASE_IDS.map((caseId) => [caseId, assignSplit(caseId, policy)]),
    )

    expect(assignments).toEqual({
      "case-001": "explore",
      "case-002": "confirm",
      "case-003": "explore",
      "case-004": "explore",
      "case-005": "confirm",
      "case-006": "explore",
    })
  })

  it("does not reassign existing cases when the suite grows", () => {
    const initial = partitionEvalset(createEvalset())
    const extended = partitionEvalset(createEvalset([...CASE_IDS, "case-new"]))

    for (const caseId of CASE_IDS) {
      const initialSplit = initial.receipt.explore_case_ids.includes(caseId) ? "explore" : "confirm"
      const extendedSplit = extended.receipt.explore_case_ids.includes(caseId)
        ? "explore"
        : "confirm"
      expect(extendedSplit).toBe(initialSplit)
    }
  })
})

describe("partitionEvalset", () => {
  it("produces a complete disjoint partition and a valid binding receipt", () => {
    const partition = partitionEvalset(createEvalset())
    const exploreIds = partition.explore.map(({ case_id: caseId }) => caseId)
    const confirmIds = partition.confirm.map(({ case_id: caseId }) => caseId)

    expect(new Set([...exploreIds, ...confirmIds])).toEqual(new Set(CASE_IDS))
    expect(exploreIds.filter((caseId) => confirmIds.includes(caseId))).toEqual([])
    expect(PartitionReceiptSchema.safeParse(partition.receipt).success).toBe(true)
    expect(verifyPartitionReceipt(createEvalset(), partition.receipt)).toEqual(partition.receipt)
  })

  it("rejects binding digest tampering", () => {
    const evalset = createEvalset()
    const receipt = partitionEvalset(evalset).receipt

    for (const field of ["evalset_digest", "split_policy_digest", "assignment_digest"] as const) {
      expect(PartitionReceiptSchema.safeParse({ ...receipt, [field]: DIGEST_B }).success).toBe(
        false,
      )
    }

    const otherWithoutDigest = { ...evalset, evalset_id: "other-evalset" }
    const otherEvalset = {
      ...otherWithoutDigest,
      content_digest: calculateEvalsetDigest(otherWithoutDigest),
    }
    const otherReceipt = partitionEvalset(otherEvalset).receipt
    expect(PartitionReceiptSchema.safeParse(otherReceipt).success).toBe(true)
    expect(otherReceipt.evalset_digest).not.toBe(evalset.content_digest)
    expect(() => verifyPartitionReceipt(evalset, otherReceipt)).toThrow()
  })

  it("rejects an internally consistent receipt whose assignments violate the policy", () => {
    const evalset = createEvalset()
    const receipt = partitionEvalset(evalset).receipt
    const assignments = receipt.assignments.map(({ case_id: caseId, split }) => ({
      case_id: caseId,
      split: split === "explore" ? ("confirm" as const) : ("explore" as const),
    }))
    const forged = {
      ...receipt,
      assignments,
      explore_case_ids: assignments
        .filter(({ split }) => split === "explore")
        .map(({ case_id: caseId }) => caseId),
      confirm_case_ids: assignments
        .filter(({ split }) => split === "confirm")
        .map(({ case_id: caseId }) => caseId),
      assignment_digest: calculateAssignmentDigest(
        receipt.evalset_digest,
        receipt.split_policy_digest,
        assignments,
      ),
    }

    expect(PartitionReceiptSchema.safeParse(forged).success).toBe(true)
    expect(forged.assignment_digest).not.toBe(receipt.assignment_digest)
    expect(() => verifyPartitionReceipt(evalset, forged)).toThrow()
  })

  it("fails closed when a declared suite produces an empty split", () => {
    expect(() => partitionEvalset(createEvalset(["case-001", "case-003"]))).toThrow()
  })

  it("rejects partial or policy-inconsistent declared assignments", () => {
    const evalset = createEvalset()
    const partial = [{ case_id: "case-001", split: "explore" as const }]
    const inconsistent = CASE_IDS.map((caseId) => ({
      case_id: caseId,
      split: "explore" as const,
    }))

    expect(partial).toHaveLength(1)
    expect(inconsistent.find(({ case_id: caseId }) => caseId === "case-002")?.split).toBe("explore")
    expect(assignSplit("case-002", SplitPolicySchema.parse(evalset.split_policy))).toBe("confirm")
    expect(() => partitionEvalset(evalset, partial)).toThrow()
    expect(() => partitionEvalset(evalset, inconsistent)).toThrow()
  })

  it("exposes only exploration cases to the patch-authoring view", () => {
    const evalset = createEvalset()
    const partition = partitionEvalset(evalset)
    const authoring = getAuthoringCases(evalset)
    const rendered = JSON.stringify(authoring)

    expect(authoring.map(({ case_id: caseId }) => caseId)).toEqual(
      partition.receipt.explore_case_ids,
    )
    for (const confirmCase of partition.confirm) {
      expect(rendered).not.toContain(confirmCase.case_id)
      expect(rendered).not.toContain(confirmCase.instruction)
    }
  })
})

describe("verifyPartitionReceipt", () => {
  it("returns a typed error for an expected receipt digest mismatch", () => {
    // Given
    const evalset = createEvalset()
    const receipt = partitionEvalset(evalset).receipt
    const tampered = { ...receipt, assignment_digest: DIGEST_B }

    // When
    const error = capturePartitionReceiptError(() => verifyPartitionReceipt(evalset, tampered))

    // Then
    expect(error).toBeInstanceOf(PartitionReceiptError)
    expect(error.code).toBe(PartitionReceiptErrorCode.invalid_receipt)
  })

  it("returns a typed error for a receipt that binds another evalset", () => {
    // Given
    const evalset = createEvalset()
    const otherWithoutDigest = { ...evalset, evalset_id: "other-evalset" }
    const otherEvalset = {
      ...otherWithoutDigest,
      content_digest: calculateEvalsetDigest(otherWithoutDigest),
    }
    const foreignReceipt = partitionEvalset(otherEvalset).receipt

    // When
    const error = capturePartitionReceiptError(() =>
      verifyPartitionReceipt(evalset, foreignReceipt),
    )

    // Then
    expect(error.code).toBe(PartitionReceiptErrorCode.evalset_digest_mismatch)
    expect(error.message).toBe("partition receipt evalset digest does not match evalset")
  })

  it("returns typed codes for internally consistent policy and assignment mismatches", () => {
    // Given
    const evalset = createEvalset()
    const receipt = partitionEvalset(evalset).receipt
    const policy = { ...receipt.policy, salt: "other-salt" }
    const splitPolicyDigest = calculateSplitPolicyDigest(policy)
    const policyMismatch = {
      ...receipt,
      policy,
      split_policy_digest: splitPolicyDigest,
      assignment_digest: calculateAssignmentDigest(
        receipt.evalset_digest,
        splitPolicyDigest,
        receipt.assignments,
      ),
    }
    const assignments = receipt.assignments.map(({ case_id: caseId, split }) => ({
      case_id: caseId,
      split: split === "explore" ? ("confirm" as const) : ("explore" as const),
    }))
    const assignmentMismatch = {
      ...receipt,
      assignments,
      explore_case_ids: assignments
        .filter(({ split }) => split === "explore")
        .map(({ case_id: caseId }) => caseId),
      confirm_case_ids: assignments
        .filter(({ split }) => split === "confirm")
        .map(({ case_id: caseId }) => caseId),
      assignment_digest: calculateAssignmentDigest(
        receipt.evalset_digest,
        receipt.split_policy_digest,
        assignments,
      ),
    }

    // When
    const policyError = capturePartitionReceiptError(() =>
      verifyPartitionReceipt(evalset, policyMismatch),
    )
    const assignmentError = capturePartitionReceiptError(() =>
      verifyPartitionReceipt(evalset, assignmentMismatch),
    )

    // Then
    expect(policyError.code).toBe(PartitionReceiptErrorCode.split_policy_mismatch)
    expect(assignmentError.code).toBe(PartitionReceiptErrorCode.assignment_mismatch)
  })

  it("does not convert an unexpected evalset property failure into a receipt error", () => {
    // Given
    const receipt = partitionEvalset(createEvalset()).receipt
    const unexpected = new TypeError("unexpected evalset property access")
    const evalset = new Proxy(
      {},
      {
        get: () => {
          throw unexpected
        },
      },
    )

    // When
    const error = captureUnknownError(() => verifyPartitionReceipt(evalset, receipt))

    // Then
    expect(error).toBe(unexpected)
  })
})

function capturePartitionReceiptError(invoke: () => unknown): PartitionReceiptError {
  const error = captureUnknownError(invoke)
  if (error instanceof PartitionReceiptError) {
    return error
  }
  throw error
}

function captureUnknownError(invoke: () => unknown): unknown {
  try {
    invoke()
  } catch (error) {
    if (error instanceof Error) {
      return error
    }
    return error
  }
  throw new Error("test fixture must cause verification to fail")
}
