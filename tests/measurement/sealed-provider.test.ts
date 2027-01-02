import { describe, expect, it } from "vitest"
import type { VerifierEvidenceBundle } from "../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { MeasurementPolicyV2Schema } from "../../src/measurement/policy.js"
import { MeasurementReceiptSchema, sealMeasurementReceipt } from "../../src/measurement/receipts.js"
import { measureSealedStage } from "../../src/measurement/sealed-provider.js"
import { createVerifierBundle } from "../evidence/fixtures.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

const DIGEST_A = `sha256:${"a".repeat(64)}`
const DIGEST_B = `sha256:${"b".repeat(64)}`

describe("sealed measurement boundary", () => {
  it("binds policy, accounting, sensitivity, and readiness into the receipt digest", () => {
    // Given
    const request = createSealedRequest()

    // When
    const receipt = measureSealedStage(request)

    // Then
    expect(receipt.measurement_policy_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(receipt.accounting).toEqual({
      unique_cases: 2,
      planned_primary_pairs: 2,
      primary_complete_pairs: 2,
      all_complete_pairs: 2,
      variant_attempts: 4,
      missing_units: {
        total: 0,
        baseline: 0,
        candidate: 0,
        by_reason: { infra: 0, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
      },
      endpoint_failures: {
        total: 0,
        baseline: 0,
        candidate: 0,
        by_reason: { agent_timeout: 0, agent_budget: 0 },
      },
    })
    expect(receipt.missingness_sensitivity.planned_cases).toBe(2)
    expect(receipt.confirmation_readiness).toEqual({
      read: "not_measured",
      reasons: ["confirmation_disabled"],
      power_guaranteed: false,
    })

    const tamperedPolicy = {
      ...receipt,
      measurement_policy_digest: DIGEST_B,
    }
    const tamperedAccounting = {
      ...receipt,
      accounting: { ...receipt.accounting, variant_attempts: 999 },
    }
    const { content_digest: _digest, ...payload } = receipt
    expect(MeasurementReceiptSchema.safeParse(tamperedPolicy).success).toBe(false)
    expect(MeasurementReceiptSchema.safeParse(tamperedAccounting).success).toBe(false)
    expect(() =>
      sealMeasurementReceipt({
        ...payload,
        confirmation_readiness: {
          read: "not_measured",
          reasons: ["future_untyped_reason"],
          power_guaranteed: false,
        },
      }),
    ).toThrow()
  })

  it("counts endpoint failures as observed false and infrastructure failures as missing", () => {
    // Given
    const request = createSealedRequest()
    const baseline = withOutcome(request.baseline, "case-001", {
      kind: "indeterminate",
      reason: "agent_timeout",
    })
    const candidate = withOutcome(request.candidate, "case-002", {
      kind: "unknown",
      reason: "verifier_infra",
    })

    // When
    const receipt = measureSealedStage({ ...request, baseline, candidate })

    // Then
    expect(receipt.accounting.endpoint_failures).toEqual({
      total: 1,
      baseline: 1,
      candidate: 0,
      by_reason: { agent_timeout: 1, agent_budget: 0 },
    })
    expect(receipt.accounting.missing_units).toEqual({
      total: 1,
      baseline: 0,
      candidate: 1,
      by_reason: { infra: 0, verifier_infra: 1, exhausted_retries: 0, not_started: 0 },
    })
    expect(receipt.accounting.primary_complete_pairs).toBe(1)
    expect(receipt.observations).toEqual({ tasks: 2, runs_per_task: 1, paired: 1, missing: 1 })
  })

  it.each([
    { reason: "agent_budget", family: "endpoint", key: "agent_budget" },
    { reason: "infra", family: "missing", key: "infra" },
    // Environment-caused: a dropped link is missing data, never a failure scored against an arm.
    { reason: "agent_transport", family: "missing", key: "infra" },
    { reason: "exhausted_retries", family: "missing", key: "exhausted_retries" },
    { reason: "untyped verifier response", family: "missing", key: "verifier_infra" },
  ] as const)("maps unresolved reason $reason into the declared disposition taxonomy", (sample) => {
    // Given
    const request = createSealedRequest()
    const candidate = withOutcome(request.candidate, "case-001", {
      kind: "indeterminate",
      reason: sample.reason,
    })

    // When
    const receipt = measureSealedStage({ ...request, candidate })

    // Then
    switch (sample.family) {
      case "endpoint":
        expect(receipt.accounting.endpoint_failures.by_reason[sample.key]).toBe(1)
        break
      case "missing":
        expect(receipt.accounting.missing_units.by_reason[sample.key]).toBe(1)
        break
      default:
        assertNever(sample)
    }
  })

  /**
   * Arms run one after the other, so the wall-clock moment of an outage is correlated with
   * the arm that was running. A transport failure scored as `false` would let the network vote
   * in the comparison; it is a missing unit for either arm instead, and the endpoint-failure
   * accounting never names it.
   */
  it.each(["baseline", "candidate"] as const)(
    "counts a %s transport failure as a missing infra unit and never as an endpoint failure",
    (arm) => {
      const request = createSealedRequest()
      const changed = withOutcome(request[arm], "case-001", {
        kind: "unknown",
        reason: "agent_transport",
      })

      const receipt = measureSealedStage({ ...request, [arm]: changed })

      expect(receipt.accounting.endpoint_failures).toEqual({
        total: 0,
        baseline: 0,
        candidate: 0,
        by_reason: { agent_timeout: 0, agent_budget: 0 },
      })
      expect(receipt.accounting.missing_units).toMatchObject({
        total: 1,
        [arm]: 1,
        by_reason: { infra: 1, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
      })
      expect(receipt.accounting.primary_complete_pairs).toBe(1)
      expect(receipt.observations).toMatchObject({ paired: 1, missing: 1 })
      expect(canonicalJson(receipt)).not.toContain("agent_transport")
    },
  )

  /**
   * An answer the verifier refused on admission, or no answer at all, is the agent's result. It
   * is scored `false` against whichever arm produced it, by the same rule for both, and the
   * refusal reason stays on the unit.
   */
  it.each(
    ["baseline", "candidate"].flatMap((arm) =>
      [
        "answer_malformed",
        "answer_byte_limit",
        "answer_case_mismatch",
        "answer_duplicate_path",
        "answer_path_not_allowed",
        "no_answer",
      ].map((detail) => ({ arm: arm as "baseline" | "candidate", detail })),
    ),
  )("scores a $arm agent_answer ($detail) as an endpoint failure", ({ arm, detail }) => {
    const request = createSealedRequest()
    const changed = withOutcome(request[arm], "case-001", {
      kind: detail === "no_answer" ? "unknown" : "indeterminate",
      reason: "agent_answer",
      detail,
    })

    const receipt = measureSealedStage({ ...request, [arm]: changed })

    expect(receipt.accounting.endpoint_failures).toEqual({
      total: 1,
      baseline: arm === "baseline" ? 1 : 0,
      candidate: arm === "candidate" ? 1 : 0,
      by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 1 },
    })
    expect(receipt.accounting.missing_units.total).toBe(0)
    expect(receipt.accounting.primary_complete_pairs).toBe(2)
    expect(receipt.observations).toMatchObject({ paired: 2, missing: 0 })
    expect(MeasurementReceiptSchema.parse(receipt)).toEqual(receipt)
  })

  it("keeps the verifier's own failure missing, with its reason, and never as agent_answer", () => {
    const request = createSealedRequest()
    const candidate = withOutcome(
      withOutcome(request.candidate, "case-001", {
        kind: "indeterminate",
        reason: "verifier_infra",
        detail: "companion_test_indeterminate",
      }),
      "case-002",
      // Routed to agent_answer, but without a detail from the closed set the attribution is
      // not established.
      { kind: "indeterminate", reason: "agent_answer", detail: "answer_is_suspicious" },
    )

    const receipt = measureSealedStage({ ...request, candidate })

    expect(receipt.accounting.missing_units).toEqual({
      total: 2,
      baseline: 0,
      candidate: 2,
      by_reason: { infra: 0, verifier_infra: 2, exhausted_retries: 0, not_started: 0 },
    })
    expect(receipt.accounting.endpoint_failures).toEqual({
      total: 0,
      baseline: 0,
      candidate: 0,
      by_reason: { agent_timeout: 0, agent_budget: 0 },
    })
  })

  /**
   * The optional plan-field pin: a stage with no refused answer seals byte for byte what it
   * sealed before `agent_answer` existed. The digests come from these exact requests, one clean
   * and one with a timeout and a `verifier_infra`, so a count written out as zero, or any other
   * reshaping, fails here.
   */
  it("seals a stage without refused answers to the receipt it sealed before agent_answer", () => {
    const request = createSealedRequest()
    const mixed = {
      ...request,
      baseline: withOutcome(request.baseline, "case-001", {
        kind: "unknown",
        reason: "agent_timeout",
      }),
      candidate: withOutcome(request.candidate, "case-002", {
        kind: "indeterminate",
        reason: "verifier_infra",
      }),
    }

    expect(measureSealedStage(request).content_digest).toBe(
      "sha256:fe05d7b247e78957345ee25907ea8f314d6a57923d1163ca41750dd7e7b6963c",
    )
    expect(measureSealedStage(mixed).content_digest).toBe(
      "sha256:8c7efa06e81dfba3d8ca6373e64241ccdfb37092e61540f2e0b2ce86b12c66e2",
    )
  })

  it("reads a receipt sealed before agent_answer existed and refuses a zero written out", () => {
    const receipt = measureSealedStage(createSealedRequest())
    const { content_digest: _digest, ...payload } = receipt

    // No refusal: the key is absent, exactly as every earlier receipt was sealed.
    expect("agent_answer" in receipt.accounting.endpoint_failures.by_reason).toBe(false)
    expect(MeasurementReceiptSchema.safeParse(receipt).success).toBe(true)
    expect(() =>
      sealMeasurementReceipt({
        ...payload,
        accounting: {
          ...payload.accounting,
          endpoint_failures: {
            ...payload.accounting.endpoint_failures,
            by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 0 },
          },
        },
      }),
    ).toThrow()
    expect(() =>
      sealMeasurementReceipt({
        ...payload,
        accounting: {
          ...payload.accounting,
          endpoint_failures: {
            ...payload.accounting.endpoint_failures,
            by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 1 },
          },
        },
      }),
    ).toThrow()
  })

  it("fails closed without non-finite digest input when a stable endpoint returns scalar data", () => {
    // Given
    const request = createSealedRequest()
    const candidate = withScalarOutcome(request.candidate, "case-001", 0.5)

    // When
    const receipt = measureSealedStage({ ...request, candidate })

    // Then
    expect(MeasurementReceiptSchema.safeParse(receipt).success).toBe(true)
    expect(receipt.accounting.variant_attempts).toBe(4)
    expect(receipt.confirmation_readiness).toEqual({
      read: "not_measured",
      reasons: ["stable_prerequisites_unavailable"],
      power_guaranteed: false,
    })
  })
})

function createSealedRequest() {
  const baseline = createVerifierBundle("baseline", { caseIds: ["case-001", "case-002"] })
  const candidate = createVerifierBundle("candidate", { caseIds: ["case-001", "case-002"] })
  return {
    runId: DIGEST_A,
    stage: "held_out" as const,
    stageInputDigest: DIGEST_A,
    projectConfigDigest: DIGEST_A,
    expectedCaseIds: ["case-001", "case-002"],
    baseline,
    candidate,
    policy: MeasurementPolicyV2Schema.parse(
      createProviderFixture({ minimumPairs: 1 }).request.policy,
    ),
    requiredClaimIds: new Set(["non_regression", "confirmation_readiness"]),
  }
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected disposition expectation: ${String(value)}`)
}

function withOutcome(
  bundle: VerifierEvidenceBundle,
  caseId: string,
  outcome: Readonly<{
    readonly kind: "unknown" | "indeterminate"
    readonly reason: string
    readonly detail?: string
  }>,
): VerifierEvidenceBundle {
  const payload = {
    ...bundle,
    outcomes: bundle.outcomes.map((item) =>
      item.case_id === caseId ? { ...item, outcome } : item,
    ),
  }
  const { content_digest: _digest, ...unsealed } = payload
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}

function withScalarOutcome(
  bundle: VerifierEvidenceBundle,
  caseId: string,
  value: number,
): VerifierEvidenceBundle {
  const payload = {
    ...bundle,
    outcomes: bundle.outcomes.map((item) =>
      item.case_id === caseId ? { ...item, outcome: { kind: "scalar" as const, value } } : item,
    ),
  }
  const { content_digest: _digest, ...unsealed } = payload
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}
