import { describe, expect, it } from "vitest"
import { calculateEvalsetDigest, EvalsetSchema } from "../../src/index.js"
import { CASE_IDS, createEvalset } from "./fixtures.js"

describe("EvalsetSchema", () => {
  it("accepts a versioned development evalset with verifier references", () => {
    expect(EvalsetSchema.safeParse(createEvalset()).success).toBe(true)
  })

  it("rejects duplicate case identifiers", () => {
    const evalset = createEvalset(["case-001", "case-001"])

    expect(EvalsetSchema.safeParse(evalset).success).toBe(false)
  })

  it("rejects an evalset whose declared digest does not match its contents", () => {
    const evalset = createEvalset()

    expect(EvalsetSchema.safeParse({ ...evalset, evalset_id: "tampered" }).success).toBe(false)
  })

  it("rejects embedded verifier implementation code", () => {
    const evalset = createEvalset()
    const firstCase = evalset.cases[0]
    if (firstCase === undefined) {
      throw new Error("test fixture must contain a case")
    }
    const invalid = {
      ...evalset,
      cases: [
        { ...firstCase, verifier: { ...firstCase.verifier, code: "return true" } },
        ...evalset.cases.slice(1),
      ],
    }

    expect(EvalsetSchema.safeParse(invalid).success).toBe(false)
  })

  it.each([
    "data:text/javascript,return true",
    "javascript:return true",
    "../verifier",
    "file:///tmp/verifier.js",
    "return true",
    "verifier.js",
    "eval",
    "return",
  ])("rejects executable or path-like verifier identity %s", (verifierId) => {
    const evalset = createEvalset()
    const firstCase = evalset.cases[0]
    if (firstCase === undefined) {
      throw new Error("test fixture must contain a case")
    }
    const invalidWithoutDigest = {
      ...evalset,
      cases: [
        { ...firstCase, verifier: { ...firstCase.verifier, verifier_id: verifierId } },
        ...evalset.cases.slice(1),
      ],
    }
    const invalid = {
      ...invalidWithoutDigest,
      content_digest: calculateEvalsetDigest(invalidWithoutDigest),
    }

    expect(EvalsetSchema.safeParse(invalid).success).toBe(false)
  })

  it.each([0, 1, -0.1, 1.1])("rejects confirm_fraction %s", (confirmFraction) => {
    const evalset = createEvalset()
    const invalidWithoutDigest = {
      ...evalset,
      split_policy: { ...evalset.split_policy, confirm_fraction: confirmFraction },
    }
    const invalid = {
      ...invalidWithoutDigest,
      content_digest: calculateEvalsetDigest(invalidWithoutDigest),
    }

    expect(EvalsetSchema.safeParse(invalid).success).toBe(false)
  })

  it("marks synthetic fixtures as prohibited from benchmark claims", () => {
    const evalset = EvalsetSchema.parse(createEvalset())

    expect(evalset.classification).toBe("synthetic_fixture")
    expect(evalset.reporting.benchmark_claims).toBe("prohibited")
    expect(evalset.cases.map(({ case_id: caseId }) => caseId)).toEqual(CASE_IDS)
  })

  it("rejects synthetic cases mislabeled as a curated development evalset", () => {
    const evalset = createEvalset()
    const invalidWithoutDigest = { ...evalset, classification: "curated_development" }
    const invalid = {
      ...invalidWithoutDigest,
      content_digest: calculateEvalsetDigest(invalidWithoutDigest),
    }

    expect(EvalsetSchema.safeParse(invalid).success).toBe(false)
  })
})
