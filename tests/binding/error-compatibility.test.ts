import { describe, expect, it } from "vitest"

import {
  BindingFailureCode,
  bindVerifierOutcomes,
  VerifierBindingError,
  type VerifierBindingFailureCode,
} from "../../src/index.js"
import { DIGEST_B, DIGEST_C } from "../contracts/fixtures.js"
import { expectBindingFailure } from "./assertions.js"
import { createBindingRequest } from "./fixtures.js"

type BindingFailureScenario = readonly [
  code: VerifierBindingFailureCode,
  invoke: () => unknown,
  hasCause: boolean,
]

const v1BindingFailureCodes = [
  BindingFailureCode.invalidInput,
  BindingFailureCode.invalidPartitionReceipt,
  BindingFailureCode.duplicateOutcomeCase,
  BindingFailureCode.foreignOutcomeCase,
  BindingFailureCode.missingOutcomeCase,
  BindingFailureCode.foreignTraceCase,
  BindingFailureCode.identityMismatch,
  BindingFailureCode.verifierMismatch,
  BindingFailureCode.outcomeKindMismatch,
  BindingFailureCode.traceIdentityInvalid,
  BindingFailureCode.provenanceMismatch,
  BindingFailureCode.partitionMismatch,
  BindingFailureCode.sealedTestUnavailable,
] as const satisfies readonly VerifierBindingFailureCode[]

const publicBindingFailureScenarios = [
  [BindingFailureCode.invalidInput, () => bindVerifierOutcomes({}), true],
  [
    BindingFailureCode.invalidPartitionReceipt,
    () => {
      const request = createBindingRequest()
      return bindVerifierOutcomes({
        ...request,
        receipt: { ...request.receipt, assignment_digest: DIGEST_C },
      })
    },
    true,
  ],
  [
    BindingFailureCode.duplicateOutcomeCase,
    () => {
      const request = createBindingRequest()
      const outcome = firstOutcome(request)
      return bindVerifierOutcomes({ ...request, outcomes: [outcome, outcome] })
    },
    false,
  ],
  [
    BindingFailureCode.foreignOutcomeCase,
    () => {
      const request = createBindingRequest()
      return bindVerifierOutcomes({
        ...request,
        outcomes: [{ ...firstOutcome(request), case_id: "foreign-case" }],
      })
    },
    false,
  ],
  [
    BindingFailureCode.missingOutcomeCase,
    () => bindVerifierOutcomes({ ...createBindingRequest(), outcomes: [] }),
    false,
  ],
  [
    BindingFailureCode.foreignTraceCase,
    () => bindVerifierOutcomes(createBindingRequest({ caseIds: ["foreign-case"] })),
    false,
  ],
  [
    BindingFailureCode.identityMismatch,
    () => {
      const request = createBindingRequest()
      return bindVerifierOutcomes({
        ...request,
        outcomes: [{ ...firstOutcome(request), run_id: "different-run" }],
      })
    },
    false,
  ],
  [
    BindingFailureCode.verifierMismatch,
    () => {
      const request = createBindingRequest()
      return bindVerifierOutcomes({
        ...request,
        outcomes: [
          {
            ...firstOutcome(request),
            verifier: { ...firstOutcome(request).verifier, verifier_digest: DIGEST_B },
          },
        ],
      })
    },
    false,
  ],
  [
    BindingFailureCode.outcomeKindMismatch,
    () => {
      const request = createBindingRequest()
      return bindVerifierOutcomes({
        ...request,
        outcomes: [{ ...firstOutcome(request), outcome: { kind: "scalar", value: 1 } }],
      })
    },
    false,
  ],
  [
    BindingFailureCode.provenanceMismatch,
    () => {
      const request = createBindingRequest()
      return bindVerifierOutcomes({
        ...request,
        outcomes: [{ ...firstOutcome(request), trace_digest: DIGEST_C }],
      })
    },
    false,
  ],
  [
    BindingFailureCode.partitionMismatch,
    () =>
      bindVerifierOutcomes(createBindingRequest({ stages: new Map([["case-001", "held_out"]]) })),
    false,
  ],
  [
    BindingFailureCode.sealedTestUnavailable,
    () =>
      bindVerifierOutcomes(
        createBindingRequest({ stages: new Map([["case-001", "sealed_test"]]) }),
      ),
    false,
  ],
] as const satisfies readonly BindingFailureScenario[]

describe("v1 verifier binding errors", () => {
  it("keeps the complete declared failure-code vocabulary", () => {
    // Given
    const expectedCodes = [
      "invalid_input",
      "invalid_partition_receipt",
      "duplicate_outcome_case",
      "foreign_outcome_case",
      "missing_outcome_case",
      "foreign_trace_case",
      "identity_mismatch",
      "verifier_mismatch",
      "outcome_kind_mismatch",
      "trace_identity_invalid",
      "provenance_mismatch",
      "partition_mismatch",
      "sealed_test_unavailable",
    ]

    // When
    const actualCodes = [...v1BindingFailureCodes]

    // Then
    expect(actualCodes).toEqual(expectedCodes)
  })

  it.each(v1BindingFailureCodes)("preserves %s on the typed error boundary", (code) => {
    // Given
    const cause = new Error("underlying failure")

    // When
    const error = new VerifierBindingError(code, "compatibility failure", cause)

    // Then
    expect(error).toBeInstanceOf(VerifierBindingError)
    expect(error.code).toBe(code)
    expect(error.cause).toBe(cause)
  })

  it.each(publicBindingFailureScenarios)(
    "returns %s with the current cause contract",
    (code, invoke, hasCause) => {
      // Given
      const expectedCode = code

      // When
      const error = expectBindingFailure(invoke, expectedCode, hasCause)

      // Then
      expect(error.code).toBe(expectedCode)
    },
  )
})

function firstOutcome(request: ReturnType<typeof createBindingRequest>) {
  const outcome = request.outcomes[0]
  if (outcome === undefined) {
    throw new Error("fixture must provide an outcome")
  }
  return outcome
}
