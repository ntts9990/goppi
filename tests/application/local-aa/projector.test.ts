import { describe, expect, it } from "vitest"

import {
  type LocalAaParsedOutcomeV1,
  LocalAaUnitProjectionV1Schema,
  sealLocalAaParsedOutcome,
} from "../../../src/application/local-aa/contracts.js"
import {
  createLocalAaExecutionAssurance,
  createLocalAaLimitations,
  projectLocalAaPair,
} from "../../../src/application/local-aa/projector.js"
import { AGENT_ANSWER_REJECTIONS } from "../../../src/measurement/observation-contracts.js"
import {
  plannedDisposition,
  verifierReasonOutcome,
} from "../../../src/measurement/planned-disposition.js"
import { createCompletedLocalAaFacts, createFrozenLocalAaEnrollment } from "./contract-fixtures.js"
import { LOCAL_AA_GOLDEN_KEY } from "./golden-vectors.js"

describe("local A/A projector", () => {
  it("AA-PROJ-001 preserves planned denominator and counts binary pairs", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const count = enrollment.ordered_case_ids.length
    const facts = createCompletedLocalAaFacts(enrollment, {
      baseline: Array.from({ length: count }, () => false),
      candidate: Array.from({ length: count }, () => true),
    })
    const projection = projectLocalAaPair({ enrollment, ...facts })
    expect(projection.planned_pairs).toBe(count)
    expect(projection.complete_pairs).toBe(count)
    expect(projection.missing_pairs).toBe(0)
    expect(projection.paired_counts).toEqual({
      fail_fail: 0,
      fail_pass: count,
      pass_fail: 0,
      pass_pass: 0,
    })
    expect(projection.descriptive_interval).toBeDefined()
  })

  it("AA-PROJ-003 reports missing units and blocks the target read", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const projection = projectLocalAaPair({
      enrollment,
      processObservations: [],
      parsedOutcomes: [],
    })
    expect(projection.complete_pairs).toBe(0)
    expect(projection.missing_pairs).toBe(projection.planned_pairs)
    expect(projection.missing_units.by_reason.not_started).toBe(projection.planned_pairs * 2)
    expect(projection.descriptive_interval).toBeUndefined()
    expect(projection.target_improvement.read).toBe("not_measured")
    expect(projection.target_improvement.limitations).toEqual([
      "minimum_pairs_not_met",
      "missing_pairs_present",
    ])
  })

  it("AA-RES-004 does not infer a budget endpoint from an arbitrary abort", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const count = enrollment.ordered_case_ids.length
    const facts = createCompletedLocalAaFacts(enrollment, {
      baseline: Array.from({ length: count }, () => true),
      candidate: Array.from({ length: count }, () => true),
    })
    const firstRunner = facts.processObservations.find(
      (observation) => observation.operation === "runner",
    )
    if (firstRunner === undefined) throw new TypeError("fixture runner unavailable")
    const processObservations = facts.processObservations
      .filter(
        (observation) =>
          !(
            observation.arm === firstRunner.arm &&
            observation.case_id === firstRunner.case_id &&
            observation.operation === "verifier"
          ),
      )
      .map((observation) =>
        observation === firstRunner
          ? {
              ...observation,
              receipt: { ...observation.receipt, termination_reason: "aborted" as const },
            }
          : observation,
      )
    const projection = projectLocalAaPair({
      enrollment,
      processObservations,
      parsedOutcomes: facts.parsedOutcomes.filter(
        (outcome) => !(outcome.arm === firstRunner.arm && outcome.case_id === firstRunner.case_id),
      ),
    })
    expect(projection.endpoint_failures.by_reason.agent_budget).toBe(0)
    expect(projection.missing_units.by_reason.infra).toBe(1)
    expect(projection.target_improvement.read).toBe("not_measured")
    expect(
      createLocalAaExecutionAssurance(processObservations, enrollment).process_separation,
    ).toBe("not_fully_observed")
  })

  it.each(AGENT_ANSWER_REJECTIONS)(
    "AA-PROJ-ANS reads a stored %s refusal as the paired run does",
    (reason) => {
      const { enrollment } = createFrozenLocalAaEnrollment()
      const count = enrollment.ordered_case_ids.length
      const facts = createCompletedLocalAaFacts(enrollment, {
        baseline: Array.from({ length: count }, () => true),
        candidate: Array.from({ length: count }, () => true),
      })
      const [first, ...rest] = facts.parsedOutcomes
      if (first === undefined) throw new TypeError("fixture outcome unavailable")
      const refusal = { kind: "indeterminate" as const, reason }

      const projection = projectLocalAaPair({
        enrollment,
        processObservations: facts.processObservations,
        parsedOutcomes: [withRecordedOutcome(first, refusal), ...rest],
      })

      const unit = projection.cases.find((entry) => entry.case_id === first.case_id)?.[first.arm]
      // The paired run records the same refusal as this bundle outcome and scores it with the
      // product's own disposition; the projector must land on the same kind, reason and detail.
      const live = plannedDisposition(
        { kind: refusal.kind, ...verifierReasonOutcome(reason) },
        first.verifier_observation_digest,
      )
      expect(unit?.disposition).toMatchObject({
        kind: live.kind,
        reason: "agent_answer",
        detail: reason,
      })
      expect(live).toMatchObject({
        kind: "endpoint_failure",
        reason: "agent_answer",
        detail: reason,
      })
      expect(unit).toMatchObject({
        runner_observation_digest: expect.stringMatching(/^sha256:/u),
        verifier_observation_digest: first.verifier_observation_digest,
        parsed_outcome_digest: expect.stringMatching(/^sha256:/u),
      })
      expect(projection.complete_pairs).toBe(count)
      expect(projection.endpoint_failures).toMatchObject({
        total: 1,
        [first.arm]: 1,
        by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 1 },
      })
      expect(projection.paired_counts.pass_pass).toBe(count - 1)
    },
  )

  it("AA-PROJ-ANS accepts no other non-binary outcome and no routed copy", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const count = enrollment.ordered_case_ids.length
    const [first] = createCompletedLocalAaFacts(enrollment, {
      baseline: Array.from({ length: count }, () => true),
      candidate: Array.from({ length: count }, () => true),
    }).parsedOutcomes
    if (first === undefined) throw new TypeError("fixture outcome unavailable")

    for (const outcome of [
      { kind: "indeterminate", reason: "companion_test_indeterminate" },
      { kind: "unknown", reason: "private verifier text" },
      { kind: "indeterminate", reason: "agent_answer", detail: "answer_malformed" },
      { kind: "indeterminate", reason: "answer_malformed", detail: "answer_malformed" },
      { kind: "scalar", value: 0.5 },
    ]) {
      expect(() => withRecordedOutcome(first, outcome)).toThrow()
    }
  })

  it("AA-PROJ-ANS requires every reference on a refused unit and keeps old projections as they were", () => {
    const disposition = {
      schema: "goppi.planned_unit_disposition.v1" as const,
      kind: "endpoint_failure" as const,
      reason: "agent_answer" as const,
      detail: "answer_malformed" as const,
      attempts: 1,
      source_receipt_digest: `sha256:${"a".repeat(64)}`,
    }
    const digest = `sha256:${"b".repeat(64)}`
    expect(
      LocalAaUnitProjectionV1Schema.safeParse({
        disposition,
        runner_observation_digest: digest,
        verifier_observation_digest: digest,
      }).success,
    ).toBe(false)
    expect(
      LocalAaUnitProjectionV1Schema.safeParse({
        disposition,
        runner_observation_digest: digest,
        verifier_observation_digest: digest,
        parsed_outcome_digest: digest,
      }).success,
    ).toBe(true)
    // A runner that settled without an answer never reached a verifier.
    expect(
      LocalAaUnitProjectionV1Schema.safeParse({
        disposition: { ...disposition, detail: "no_answer" },
        runner_observation_digest: digest,
      }).success,
    ).toBe(true)

    const { enrollment } = createFrozenLocalAaEnrollment()
    const count = enrollment.ordered_case_ids.length
    const projection = projectLocalAaPair({
      enrollment,
      ...createCompletedLocalAaFacts(enrollment, {
        baseline: Array.from({ length: count }, () => true),
        candidate: Array.from({ length: count }, () => false),
      }),
    })
    expect(projection.endpoint_failures.by_reason).toEqual({ agent_timeout: 0, agent_budget: 0 })
  })

  it("AA-PROJ-011 derives process separation only from distinct started containers", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const count = enrollment.ordered_case_ids.length
    const facts = createCompletedLocalAaFacts(enrollment, {
      baseline: Array.from({ length: count }, () => true),
      candidate: Array.from({ length: count }, () => true),
    })
    const assurance = createLocalAaExecutionAssurance(facts.processObservations, enrollment)
    expect(assurance.process_separation).toBe("observed")
    expect(assurance.started_runner_attempts).toBe(count * 2)
    expect(assurance.started_verifier_attempts).toBe(count * 2)
    expect(createLocalAaExecutionAssurance([], enrollment).process_separation).toBe(
      "not_fully_observed",
    )
  })

  it("AA-PROJ-011 requires the complete enrolled process inventory", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const count = enrollment.ordered_case_ids.length
    const facts = createCompletedLocalAaFacts(enrollment, {
      baseline: Array.from({ length: count }, () => true),
      candidate: Array.from({ length: count }, () => true),
    })
    const oneCaseBothArms = facts.processObservations.filter(
      (observation) => observation.case_id === enrollment.ordered_case_ids[0],
    )
    const assurance = createLocalAaExecutionAssurance(oneCaseBothArms, enrollment)
    expect(assurance.started_runner_attempts).toBe(2)
    expect(assurance.started_verifier_attempts).toBe(2)
    expect(assurance.process_separation).toBe("not_fully_observed")

    const endpointRunner = facts.processObservations.find(
      (observation) => observation.operation === "runner",
    )
    if (endpointRunner === undefined) throw new TypeError("fixture runner unavailable")
    const endpointWithoutVerifier = facts.processObservations
      .filter(
        (observation) =>
          !(
            observation.arm === endpointRunner.arm &&
            observation.case_id === endpointRunner.case_id &&
            observation.operation === "verifier"
          ),
      )
      .map((observation) =>
        observation === endpointRunner
          ? {
              ...observation,
              receipt: { ...observation.receipt, termination_reason: "output_limit" as const },
            }
          : observation,
      )
    expect(
      createLocalAaExecutionAssurance(endpointWithoutVerifier, enrollment).process_separation,
    ).toBe("not_fully_observed")
  })

  it("AA-PROJ-012 and AA-PROJ-014 keep conservative assurance and exact limitations", () => {
    const { enrollment } = createFrozenLocalAaEnrollment()
    const projection = projectLocalAaPair({
      enrollment,
      processObservations: [],
      parsedOutcomes: [],
    })
    const assurance = createLocalAaExecutionAssurance([], enrollment)
    expect(assurance).toMatchObject({
      statistical_independence: "not_established",
      operator_independence: "not_established",
      scorer_independence: "not_established",
      empirical_aa_calibration: false,
      confirmation_authorized: false,
      merge_authorized: false,
      revert_authorized: false,
    })
    expect(
      createLocalAaLimitations({
        projection,
        executionAssurance: assurance,
        terminalReason: "explicit_partial",
      }),
    ).toEqual([
      "conformance_only_not_model_calibration",
      "local_integrity_not_external_attestation",
      "minimum_pairs_not_met",
      "missing_pairs_present",
      "process_separation_not_fully_observed",
      "runner_not_started",
      "statistical_independence_not_established",
      "total_final_artifact_erasure_not_detectable",
    ])
  })
})

/** Re-seals a stored parsed outcome around a different verifier value, as the service would. */
function withRecordedOutcome(
  stored: LocalAaParsedOutcomeV1,
  value: unknown,
): LocalAaParsedOutcomeV1 {
  const { content_digest: _digest, authentication_tag: _tag, ...payload } = stored
  return sealLocalAaParsedOutcome(
    { ...payload, outcome: { ...payload.outcome, outcome: value } },
    LOCAL_AA_GOLDEN_KEY,
  )
}
