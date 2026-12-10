import { describe, expect, it } from "vitest"

import {
  CANDIDATE_JSON_SCORER_ID,
  CandidateJsonCallSchema,
  CandidateJsonInvocationSchema,
  calculateCandidateJsonCallDigest,
  candidateJsonInvocation,
  isCanonicalCandidateJsonExpectedBody,
  parseCanonicalCandidateJsonExpectedBody,
  serializePrivateCandidateJsonExpectedBodyV2,
} from "../../src/evalset/candidate-call-contracts.js"
import { createCompareVerifierProgram } from "../../src/verifier/compare-verifier-scripts.js"

const call = {
  schema: "goppi.candidate_json_call.v1",
  module_path: "src/calc.js",
  export_name: "calc",
  arguments: [],
  commitment_nonce: "a".repeat(64),
} as const

describe("candidate JSON call contract", () => {
  it("binds one public no-argument JavaScript export without expected material", () => {
    const parsed = CandidateJsonCallSchema.parse(call)

    expect(parsed).toEqual(call)
    expect(calculateCandidateJsonCallDigest(parsed)).toBe(calculateCandidateJsonCallDigest(call))
    expect(JSON.stringify(parsed)).not.toContain("expected")
    expect(candidateJsonInvocation(parsed)).not.toHaveProperty("commitment_nonce")
    expect(calculateCandidateJsonCallDigest({ ...call, export_name: "other" })).not.toBe(
      calculateCandidateJsonCallDigest(call),
    )
    expect(
      calculateCandidateJsonCallDigest({ ...call, commitment_nonce: "b".repeat(64) }),
    ).not.toBe(calculateCandidateJsonCallDigest(call))
  })

  it("keeps the published call digest of a fixed nonce and call", () => {
    // LP-SHA256("goppi:candidate-json-call:v1", nonce, canonical call JSON), computed outside the code.
    expect(calculateCandidateJsonCallDigest(call)).toBe(
      "sha256:5dabe92bbe1cddbe10444d32d5bdbef4472a64d1ac927f0ecfe8ec8a671b3304",
    )
  })

  it("takes no nonce in an authored call but keeps any stored hex nonce readable", () => {
    const { commitment_nonce: _nonce, ...invocation } = call
    const storedBeforeGeneration = { ...call, commitment_nonce: "0".repeat(64) }

    expect(CandidateJsonInvocationSchema.parse(invocation)).toEqual(invocation)
    expect(CandidateJsonInvocationSchema.safeParse(call).success).toBe(false)
    expect(CandidateJsonCallSchema.parse(storedBeforeGeneration)).toEqual(storedBeforeGeneration)
    expect(CandidateJsonCallSchema.safeParse(invocation).success).toBe(false)
  })

  it("matches the existing fixed JSON scorer without an evalset-to-verifier import", () => {
    const scorer = createCompareVerifierProgram({ kind: "json", expected: "2" })
    expect(scorer.verifierId).toBe(CANDIDATE_JSON_SCORER_ID)
    expect(isCanonicalCandidateJsonExpectedBody(scorer.body)).toBe(true)
  })

  it("parses canonical v1 and v2 bodies and privately commits the same expected value", () => {
    const v1 = createCompareVerifierProgram({ kind: "json", expected: '{"answer":42}' }).body
    const commitmentNonce = "b".repeat(64)
    const v2 = serializePrivateCandidateJsonExpectedBodyV2(v1, commitmentNonce)

    expect(parseCanonicalCandidateJsonExpectedBody(v1)).toEqual({
      schema: "goppi.compare_expected.v1",
      kind: "json",
      expected_file: "expected.json",
      expected: '{"answer":42}',
    })
    expect(v2).toBe(
      `{"commitment_nonce":"${commitmentNonce}","expected":"{\\"answer\\":42}","expected_file":"expected.json","kind":"json","schema":"goppi.compare_expected.v2"}`,
    )
    expect(parseCanonicalCandidateJsonExpectedBody(v2)).toEqual({
      schema: "goppi.compare_expected.v2",
      kind: "json",
      expected_file: "expected.json",
      expected: '{"answer":42}',
      commitment_nonce: commitmentNonce,
    })
    expect(isCanonicalCandidateJsonExpectedBody(v2)).toBe(true)
  })

  it.each(["", "A".repeat(64), "a".repeat(63), `${"a".repeat(64)}0`])(
    "refuses invalid private commitment nonce %j",
    (nonce) => {
      const v1 = createCompareVerifierProgram({ kind: "json", expected: "2" }).body
      expect(() => serializePrivateCandidateJsonExpectedBodyV2(v1, nonce)).toThrow()
    },
  )

  it("refuses noncanonical, duplicated, missing, or misplaced v2 commitment fields", () => {
    const nonce = "c".repeat(64)
    const expected = '"2"'
    const base = {
      commitment_nonce: nonce,
      expected,
      expected_file: "expected.json",
      kind: "json",
      schema: "goppi.compare_expected.v2",
    }
    const invalid = [
      JSON.stringify(base, null, 1),
      `{"commitment_nonce":"${nonce}","commitment_nonce":"${nonce}","expected":"\\"2\\"","expected_file":"expected.json","kind":"json","schema":"goppi.compare_expected.v2"}`,
      `{"expected":"\\"2\\"","expected_file":"expected.json","kind":"json","schema":"goppi.compare_expected.v2"}`,
      `{"commitment_nonce":"${nonce}","expected":"\\"2\\"","expected_file":"expected.json","kind":"json","schema":"goppi.compare_expected.v1"}`,
    ]

    for (const body of invalid) {
      expect(isCanonicalCandidateJsonExpectedBody(body)).toBe(false)
      expect(() => parseCanonicalCandidateJsonExpectedBody(body)).toThrow()
    }
    expect(() =>
      serializePrivateCandidateJsonExpectedBodyV2(
        serializePrivateCandidateJsonExpectedBodyV2(
          createCompareVerifierProgram({ kind: "json", expected }).body,
          nonce,
        ),
        nonce,
      ),
    ).toThrow()
  })

  it.each([
    "not JSON",
    '{"schema":"goppi.compare_expected.v1","kind":"script","expected_file":"expected.json","expected":"2"}',
    '{"schema":"goppi.compare_expected.v1","kind":"json","expected_file":"expected.json","expected":"{\\"x\\":1,\\"x\\":2}"}',
    '{"schema":"goppi.compare_expected.v1","kind":"json","expected_file":"expected.json","expected":"not JSON"}',
    '{"schema":"goppi.compare_expected.v1","kind":"json","expected_file":"expected.json","expected":"2","extra":1}',
    '{ "expected":"2","expected_file":"expected.json","kind":"json","schema":"goppi.compare_expected.v1" }',
  ])("rejects a noncanonical or invalid fixed scorer body", (body) => {
    expect(isCanonicalCandidateJsonExpectedBody(body)).toBe(false)
  })

  it.each([
    "/src/calc.js",
    "src/../calc.js",
    "src//calc.js",
    "src\\calc.js",
    "tests/calc.js",
    "src/calc.ts",
    "src/calc.js\0extra",
    "src/\ud800.js",
  ])("rejects unsafe or unsupported module path %s", (modulePath) => {
    expect(CandidateJsonCallSchema.safeParse({ ...call, module_path: modulePath }).success).toBe(
      false,
    )
  })

  it.each(["", "calc()", "a.b", "9calc", "calc\nextra"])(
    "rejects an executable export expression %s",
    (exportName) => {
      expect(CandidateJsonCallSchema.safeParse({ ...call, export_name: exportName }).success).toBe(
        false,
      )
    },
  )

  it("refuses expected values and arguments in the producer-visible call", () => {
    expect(CandidateJsonCallSchema.safeParse({ ...call, expected: 2 }).success).toBe(false)
    expect(CandidateJsonCallSchema.safeParse({ ...call, arguments: [2] }).success).toBe(false)
  })
})
