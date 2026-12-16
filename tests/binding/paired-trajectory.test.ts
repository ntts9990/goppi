import { describe, expect, it } from "vitest"

import { bindVerifierOutcomes } from "../../src/binding/bind.js"
import {
  buildPairedTrajectoryCapture,
  calculatePairedTrajectoryPolicyDigest,
  calculatePairedTrajectoryRosterDigest,
  calculatePairedTrajectorySlotQuota,
  createPairedTrajectoryRetentionPolicy,
  createUnavailablePairedTrajectoryResolvedUnit,
  measurePairedTrajectoryCanonicalBytes,
  PAIRED_TRAJECTORY_LIMITS,
  PairedTrajectoryAdmissionFactsSchema,
  type PairedTrajectoryArmFact,
  type PairedTrajectoryCapture,
  PairedTrajectoryError,
  PairedTrajectoryResolvedUnitSchema,
  PairedTrajectoryResumeEvidenceSchema,
  type PairedTrajectorySourceContext,
  PairedTrajectorySourceContextSchema,
  PairedTrajectoryUnavailableCaptureSchema,
  type PairedTrajectoryUnitIdentity,
  projectPairedTrajectoryTrace,
  resolveCaptureForBundle,
  resolvePairedTrajectoryUnit,
} from "../../src/binding/paired-trajectory.js"
import { calculateTraceDigest } from "../../src/binding/trace-digest.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { type EvalTrace, EvalTraceSchema } from "../../src/contracts/trace.js"
import { partitionEvalset } from "../../src/evalset/split.js"
import { EvalsetSchema } from "../../src/evalset/types.js"
import { createTrace, DIGEST_A, DIGEST_B } from "../contracts/fixtures.js"
import { createEvalset } from "../evalset/fixtures.js"
import { createBindingRequest, createVerifierOutcome } from "./fixtures.js"

describe("paired trajectory binding", () => {
  it("derives fixed slot quotas at both admitted boundaries", () => {
    expect(calculatePairedTrajectorySlotQuota(6)).toBe(PAIRED_TRAJECTORY_LIMITS.maxSlotBytes)
    expect(calculatePairedTrajectorySlotQuota(600)).toBe(111_820)
    expect(
      PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes + 600 * calculatePairedTrajectorySlotQuota(600),
    ).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.maxRunBytes)
    expect(() => calculatePairedTrajectorySlotQuota(5)).toThrow(PairedTrajectoryError)
    expect(() => calculatePairedTrajectorySlotQuota(601)).toThrow(PairedTrajectoryError)
  })

  it("binds admission facts to the one derived retention policy", () => {
    const retentionPolicy = createPairedTrajectoryRetentionPolicy(600)
    const admission = {
      cycle_run_id: DIGEST_A,
      plan_digest: DIGEST_B,
      execution_identity_digest: DIGEST_A,
      core_reservation_digest: DIGEST_B,
      capture_profile: "native_pi_1_3_lifecycle.v1" as const,
      planned_repeat_count: 100,
      planned_unit_count: 600,
      retention_policy: retentionPolicy,
      policy_digest: calculatePairedTrajectoryPolicyDigest(retentionPolicy),
    }
    expect(PairedTrajectoryAdmissionFactsSchema.parse(admission)).toEqual(admission)
    expect(measurePairedTrajectoryCanonicalBytes(admission)).toBeLessThanOrEqual(
      PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes,
    )
    expect(
      PairedTrajectoryAdmissionFactsSchema.safeParse({
        ...admission,
        policy_digest: DIGEST_A,
      }).success,
    ).toBe(false)
    const sixUnitPolicy = createPairedTrajectoryRetentionPolicy(6)
    expect(
      PairedTrajectoryAdmissionFactsSchema.safeParse({
        ...admission,
        planned_unit_count: 6,
        retention_policy: sixUnitPolicy,
        policy_digest: calculatePairedTrajectoryPolicyDigest(sixUnitPolicy),
      }).success,
    ).toBe(false)
  })

  it("admits a roster above the portable row ceiling as compact capture-limit missingness", () => {
    const caseIds = Array.from({ length: 10_001 }, (_, index) => `large-case-${index}`)
    const largeContext = PairedTrajectorySourceContextSchema.parse({
      ...context,
      roster_count: caseIds.length,
      roster_digest: calculatePairedTrajectoryRosterDigest(caseIds),
    })
    expect(
      PairedTrajectoryUnavailableCaptureSchema.parse({
        unit,
        context: largeContext,
        bundle_digest: DIGEST_A,
        roster_count: caseIds.length,
        roster_digest: largeContext.roster_digest,
        source_availability: "not_retained",
        unavailable_reason: "capture_limit_exceeded",
        capture_completeness: "incomplete",
      }),
    ).toMatchObject({ roster_count: 10_001, unavailable_reason: "capture_limit_exceeded" })
  })

  it("binds and projects the exact aggregate without payload attributes", () => {
    const fact = singleCaseFact()
    const capture = buildPairedTrajectoryCapture(fact, createPairedTrajectoryRetentionPolicy(6))

    expect(capture).toMatchObject({
      source_availability: "retained",
      capture_completeness: "complete",
      bundle_digest: fact.bundle.content_digest,
      trace_digest: fact.bundle.trace_digest,
    })
    if (capture.source_availability !== "retained") throw new Error("expected retained capture")
    const projected = projectPairedTrajectoryTrace(capture.trace, fact.expected_case_ids)
    expect(projected).toEqual([
      {
        case_id: "case-001",
        spans: [{ span_id: "span-001-case-001", kind: "tool", tool_name: "write", status: "ok" }],
      },
    ])
    expect(JSON.stringify(projected)).not.toContain("PRIVATE_ARGUMENT_CANARY")

    const resolved = resolvePairedTrajectoryUnit(capture, fact.bundle, fact.expected_case_ids)
    expect(resolved.cases[0]).toMatchObject({
      row_key: {
        cycle_run_id: unit.cycle_run_id,
        stage_run_id: unit.stage_run_id,
        repeat_run_id: unit.repeat_run_id,
        stage: "held_in",
        split: "explore",
        case_id: "case-001",
        arm: "candidate",
        repeat_index: 0,
      },
      evidence_digest: fact.bundle.content_digest,
      trace_digest: fact.bundle.trace_digest,
      verifier: fact.bundle.outcomes[0]?.verifier,
    })
    expect(resolved.cases[0]).not.toHaveProperty("outcome")
    expect(
      PairedTrajectoryResolvedUnitSchema.safeParse({
        ...resolved,
        source_availability: "interrupted",
        unavailable_reason: "capture_limit_exceeded",
        capture_completeness: "incomplete",
      }).success,
    ).toBe(false)
  })

  it("redacts unsafe tool names and rejects ambiguous projected attributes", () => {
    const fact = singleCaseFact()
    const trace = withSpanAttributes(fact.trace, [
      stringAttribute("openinference.span.kind", "TOOL"),
      stringAttribute("eval.step.id", "step-001"),
      stringAttribute("tool.name", "api_key_PRIVATE_TOOL_CANARY"),
      stringAttribute("goppi.tool.status", "error"),
    ])
    const traceDigest = calculateTraceDigest(trace)
    const outcomes = fact.bundle.outcomes.map((outcome) => ({
      ...outcome,
      trace_digest: traceDigest,
    }))
    const bundle = bindVerifierOutcomes({
      trace,
      evalset: fact.evalset,
      receipt: fact.receipt,
      outcomes,
    })
    const capture = buildPairedTrajectoryCapture(
      { ...fact, trace, bundle },
      createPairedTrajectoryRetentionPolicy(6),
    )
    if (capture.source_availability !== "retained") throw new Error("expected retained capture")
    expect(projectPairedTrajectoryTrace(capture.trace, ["case-001"])[0]?.spans[0]).toEqual({
      span_id: "span-001-case-001",
      kind: "tool",
      tool_name: "redacted",
      status: "error",
    })

    const sourceSpan = requiredAt(
      requiredAt(requiredAt(trace.resourceSpans, 0).scopeSpans, 0).spans,
      0,
    )
    const ambiguous = withSpanAttributes(trace, [
      ...sourceSpan.attributes,
      stringAttribute("goppi.tool.status", "ok"),
    ])
    expect(() => projectPairedTrajectoryTrace(ambiguous, ["case-001"])).toThrowError(
      expect.objectContaining({ code: "PAIRED_TRAJECTORY_PROJECTION_INVALID" }),
    )
    const mixedTypeDuplicate = withSpanAttributes(trace, [
      ...sourceSpan.attributes,
      { key: "goppi.tool.status", value: { boolValue: true } },
    ])
    expect(() => projectPairedTrajectoryTrace(mixedTypeDuplicate, ["case-001"])).toThrowError(
      expect.objectContaining({ code: "PAIRED_TRAJECTORY_PROJECTION_INVALID" }),
    )
  })

  it("accepts attribute depth 32, rejects depth 33 and cyclic input before projection", () => {
    const fact = singleCaseFact()
    const span = requiredAt(
      requiredAt(requiredAt(fact.trace.resourceSpans, 0).scopeSpans, 0).spans,
      0,
    )
    const atLimit = withSpanAttributes(fact.trace, [
      ...span.attributes,
      { key: "bounded.metadata", value: nestedAttributeValue(32) },
    ])
    expect(projectPairedTrajectoryTrace(atLimit, fact.expected_case_ids)).toHaveLength(1)

    const overLimit = withSpanAttributes(fact.trace, [
      ...span.attributes,
      { key: "bounded.metadata", value: nestedAttributeValue(33) },
    ])
    expect(() => projectPairedTrajectoryTrace(overLimit, fact.expected_case_ids)).toThrowError(
      expect.objectContaining({ code: "PAIRED_TRAJECTORY_PROJECTION_INVALID" }),
    )
    expect(
      buildPairedTrajectoryCapture(
        rebindFactTrace(fact, overLimit),
        createPairedTrajectoryRetentionPolicy(6),
      ),
    ).toMatchObject({
      source_availability: "not_retained",
      unavailable_reason: "capture_limit_exceeded",
    })

    const cycle: { arrayValue: { values: unknown[] } } = { arrayValue: { values: [] } }
    cycle.arrayValue.values.push(cycle)
    const cyclic = structuredCloneWithoutCycle(fact.trace)
    const cyclicSpan = requiredAt(
      requiredAt(requiredAt(cyclic.resourceSpans, 0).scopeSpans, 0).spans,
      0,
    )
    cyclicSpan.attributes.push({ key: "cyclic.metadata", value: cycle })
    expect(() => projectPairedTrajectoryTrace(cyclic, fact.expected_case_ids)).toThrowError(
      expect.objectContaining({ code: "PAIRED_TRAJECTORY_INPUT_INVALID" }),
    )
  })

  it("turns an otherwise valid over-span aggregate into explicit limit missingness", () => {
    const fact = singleCaseFact()
    const resource = requiredAt(fact.trace.resourceSpans, 0)
    const span = requiredAt(requiredAt(resource.scopeSpans, 0).spans, 0)
    const trace = EvalTraceSchema.parse({
      ...fact.trace,
      resourceSpans: [
        {
          ...resource,
          scopeSpans: [
            {
              spans: Array.from(
                { length: PAIRED_TRAJECTORY_LIMITS.maxSpansPerUnit + 1 },
                (_, index) => ({ ...span, spanId: `over-limit-${index}` }),
              ),
            },
          ],
        },
      ],
    })
    const expanded = rebindFactTrace(fact, trace)
    const capture = buildPairedTrajectoryCapture(expanded, createPairedTrajectoryRetentionPolicy(6))
    expect(capture).toMatchObject({
      source_availability: "not_retained",
      unavailable_reason: "capture_limit_exceeded",
      capture_completeness: "incomplete",
    })
    expect(
      resolvePairedTrajectoryUnit(capture, expanded.bundle, expanded.expected_case_ids),
    ).toMatchObject({
      context: expanded.context,
      capture_profile: "native_pi_1_3_lifecycle.v1",
      source_availability: "not_retained",
    })
  })

  it("rejects roster and bundle mismatches rather than treating them as capture limits", () => {
    const fact = singleCaseFact()
    expect(() =>
      buildPairedTrajectoryCapture(
        { ...fact, expected_case_ids: ["case-001", "case-extra"] },
        createPairedTrajectoryRetentionPolicy(6),
      ),
    ).toThrowError(expect.objectContaining({ code: "PAIRED_TRAJECTORY_ROSTER_MISMATCH" }))

    const other = singleCaseFact("baseline")
    expect(() =>
      resolvePairedTrajectoryUnit(
        buildPairedTrajectoryCapture(fact, createPairedTrajectoryRetentionPolicy(6)),
        other.bundle,
        fact.expected_case_ids,
      ),
    ).toThrowError(expect.objectContaining({ code: "PAIRED_TRAJECTORY_BINDING_MISMATCH" }))

    const retainedCapture = retained(fact)
    if (retainedCapture.source_availability !== "retained")
      throw new Error("expected retained capture")
    const sourceSpan = requiredAt(
      requiredAt(requiredAt(retainedCapture.trace.resourceSpans, 0).scopeSpans, 0).spans,
      0,
    )
    const alteredTrace = withSpanAttributes(retainedCapture.trace, [
      ...sourceSpan.attributes.filter((attribute) => attribute.key !== "goppi.tool.status"),
      stringAttribute("goppi.tool.status", "error"),
    ])
    expect(() =>
      resolvePairedTrajectoryUnit(
        {
          ...retainedCapture,
          trace: alteredTrace,
          trace_digest: calculateTraceDigest(alteredTrace),
        },
        fact.bundle,
        fact.expected_case_ids,
      ),
    ).toThrowError(expect.objectContaining({ code: "PAIRED_TRAJECTORY_BINDING_MISMATCH" }))
  })

  it("preserves an occupied retained slot only with exact authenticated resume facts", () => {
    const oldFact = singleCaseFact()
    const oldCapture = retained(oldFact)
    const recoveredFact = receiptDerivedFact(
      singleCaseFact("candidate", "error"),
      "attempt-replayed",
    )
    const recovered = buildPairedTrajectoryCapture(
      recoveredFact,
      createPairedTrajectoryRetentionPolicy(6),
    )
    expect(recovered).toMatchObject({
      source_availability: "not_retained",
      unavailable_reason: "receipt_derived_trace",
    })
    const proof = {
      observations: [
        {
          unit,
          case_id: "case-001",
          operation: "runner" as const,
          attempt_id: "attempt-replayed",
          recorded_disposition: "infra" as const,
        },
      ],
      replay_attempt_ids: ["attempt-replayed"],
    }
    const observation = requiredAt(proof.observations, 0)
    expect(
      resolveCaptureForBundle({
        expected_unit: unit,
        expected_context: oldFact.context,
        candidate: recovered,
        existing: oldCapture,
        current_case_origins: recoveredFact.case_origins,
        resume_evidence: proof,
      }),
    ).toMatchObject({
      action: "preserved_prior_capture",
      effective_source_availability: "not_retained",
      effective_unavailable_reason: "recovered_bundle_not_retained",
    })

    for (const invalid of [
      { ...proof, replay_attempt_ids: [] },
      { ...proof, observations: [{ ...observation, case_id: "other-case" }] },
      {
        ...proof,
        observations: [{ ...observation, unit: { ...unit, arm: "baseline" as const } }],
      },
    ]) {
      expect(() =>
        resolveCaptureForBundle({
          expected_unit: unit,
          expected_context: oldFact.context,
          candidate: recovered,
          existing: oldCapture,
          current_case_origins: recoveredFact.case_origins,
          resume_evidence: invalid,
        }),
      ).toThrowError(expect.objectContaining({ code: "PAIRED_TRAJECTORY_CAPTURE_CONFLICT" }))
    }
    expect(
      PairedTrajectoryResumeEvidenceSchema.safeParse({
        resumed: true,
        observations: proof.observations,
        replay_attempt_ids: proof.replay_attempt_ids,
      }).success,
    ).toBe(false)

    const preservedFact = receiptDerivedFact(
      singleCaseFact("candidate", "error"),
      "attempt-timeout",
      "preserved_recorded_endpoint",
    )
    const preservedCandidate = buildPairedTrajectoryCapture(
      preservedFact,
      createPairedTrajectoryRetentionPolicy(6),
    )
    expect(
      resolveCaptureForBundle({
        expected_unit: unit,
        expected_context: oldFact.context,
        candidate: preservedCandidate,
        existing: oldCapture,
        current_case_origins: preservedFact.case_origins,
        resume_evidence: {
          observations: [
            {
              unit,
              case_id: "case-001",
              operation: "runner",
              attempt_id: "attempt-timeout",
              recorded_disposition: "agent_timeout",
            },
          ],
          replay_attempt_ids: [],
        },
      }),
    ).toMatchObject({ action: "preserved_prior_capture" })

    const weakerSameBundle = { ...recovered, bundle_digest: oldCapture.bundle_digest }
    expect(
      resolveCaptureForBundle({
        expected_unit: unit,
        expected_context: oldFact.context,
        candidate: weakerSameBundle,
        existing: oldCapture,
        current_case_origins: recoveredFact.case_origins,
        resume_evidence: { observations: [], replay_attempt_ids: [] },
      }),
    ).toMatchObject({ action: "reuse_existing", capture: { source_availability: "retained" } })
  })

  it("represents unsupported and historical capture without invented Pi context", () => {
    const fact = singleCaseFact()
    for (const unavailable of [
      {
        source_availability: "unsupported" as const,
        unavailable_reason: "profile_not_supported" as const,
      },
      {
        source_availability: "not_retained" as const,
        unavailable_reason: "capture_policy_unrecorded" as const,
      },
    ]) {
      const resolved = createUnavailablePairedTrajectoryResolvedUnit({
        unit,
        bundle: fact.bundle,
        expected_case_ids: fact.expected_case_ids,
        ...unavailable,
      })
      expect(resolved.context).toBeNull()
      expect(resolved.capture_profile).toBeNull()
      expect(resolved.cases[0]?.spans).toEqual([])
      expect(PairedTrajectoryResolvedUnitSchema.parse(resolved)).toEqual(resolved)
      expect(
        PairedTrajectoryResolvedUnitSchema.safeParse({
          ...resolved,
          context,
          capture_profile: "native_pi_1_3_lifecycle.v1",
        }).success,
      ).toBe(false)
    }
  })

  it("keeps a real 200-case low-span aggregate retained under the one-repeat slot quota", () => {
    const fact = twoHundredCaseFact()
    const policy = createPairedTrajectoryRetentionPolicy(6)
    const capture = buildPairedTrajectoryCapture(fact, policy)
    const bytes = Buffer.byteLength(`${canonicalJson(capture)}\n`, "utf8")

    expect(capture.source_availability, `capture bytes: ${bytes}`).toBe("retained")
    expect(bytes, `capture bytes: ${bytes}`).toBeLessThanOrEqual(policy.slot_quota_bytes)
    expect(fact.receipt.confirm_case_ids.length).toBeGreaterThan(0)
    expect(fact.expected_case_ids).toHaveLength(200)
    if (capture.source_availability !== "retained") throw new Error("expected retained capture")
    expect(
      resolvePairedTrajectoryUnit(capture, fact.bundle, fact.expected_case_ids).cases,
    ).toHaveLength(200)
  })
})

const unit: PairedTrajectoryUnitIdentity = {
  cycle_run_id: DIGEST_A,
  stage_run_id: DIGEST_B,
  stage: "held_in",
  stage_input_digest: DIGEST_A,
  repeat_index: 0,
  repeat_run_id: DIGEST_B,
  arm: "candidate",
}

const context: PairedTrajectorySourceContext = {
  plan_digest: DIGEST_A,
  execution_identity_digest: DIGEST_B,
  approved_draft_digest: DIGEST_A,
  evalset_digest: DIGEST_B,
  split_policy_digest: DIGEST_A,
  assignment_digest: DIGEST_B,
  config_digest: DIGEST_B,
  runner_profile: "pi_1_3_0",
  runner_model: "example-model-1",
  runner_base_identity_digest: DIGEST_A,
  verifier_profile_identity_digest: DIGEST_B,
  verifier_runtime_digest: DIGEST_A,
  baseline_snapshot_digest: DIGEST_A,
  candidate_snapshot_digest: DIGEST_B,
  harness_identity_digest: DIGEST_A,
  primary_policy_digest: DIGEST_A,
  budget_policy_digest: DIGEST_B,
  declared_repeats: 1,
  roster_count: 1,
  roster_digest: calculatePairedTrajectoryRosterDigest(["case-001"]),
}

function singleCaseFact(
  arm: "baseline" | "candidate" = "candidate",
  toolStatus: "ok" | "error" = "ok",
): PairedTrajectoryArmFact {
  const request = createBindingRequest()
  const traceWithSpans = withSpanAttributes(request.trace, [
    stringAttribute("openinference.span.kind", "TOOL"),
    stringAttribute("eval.step.id", "step-001"),
    stringAttribute("tool.name", "write"),
    stringAttribute("goppi.tool.status", toolStatus),
    stringAttribute("tool.arguments", "PRIVATE_ARGUMENT_CANARY"),
  ])
  const trace = EvalTraceSchema.parse({
    ...traceWithSpans,
    resourceSpans: traceWithSpans.resourceSpans.map((resource) => ({
      ...resource,
      resource: {
        attributes: resource.resource.attributes.map((attribute) => {
          if (attribute.key === "eval.variant_id") return stringAttribute("eval.variant_id", arm)
          if (attribute.key === "eval.run_id")
            return stringAttribute("eval.run_id", unit.repeat_run_id)
          return attribute
        }),
      },
    })),
  })
  const traceDigest = calculateTraceDigest(trace)
  const outcomes = request.outcomes.map((outcome) => ({
    ...outcome,
    run_id: unit.repeat_run_id,
    variant_id: arm,
    trace_digest: traceDigest,
  }))
  const bundle = bindVerifierOutcomes({ ...request, trace, outcomes })
  return {
    unit: { ...unit, arm },
    context: {
      ...context,
      evalset_digest: request.receipt.evalset_digest,
      split_policy_digest: request.receipt.split_policy_digest,
      assignment_digest: request.receipt.assignment_digest,
    },
    bundle,
    trace,
    evalset: EvalsetSchema.parse(request.evalset),
    receipt: request.receipt,
    expected_case_ids: ["case-001"],
    case_origins: [{ case_id: "case-001", origin: "pi_lifecycle" }],
    verifier_observations: [{ case_id: "case-001", status: "not_observed" }],
  }
}

function receiptDerivedFact(
  fact: PairedTrajectoryArmFact,
  attemptId: string,
  recovery: "replayed_missing_answer" | "preserved_recorded_endpoint" = "replayed_missing_answer",
): PairedTrajectoryArmFact {
  return {
    ...fact,
    unit,
    case_origins: [
      {
        case_id: "case-001",
        origin: "receipt_derived",
        runner_attempt_id: attemptId,
        recovery,
      },
    ],
  }
}

function retained(fact: PairedTrajectoryArmFact): PairedTrajectoryCapture {
  return buildPairedTrajectoryCapture(fact, createPairedTrajectoryRetentionPolicy(6))
}

function withSpanAttributes(
  traceInput: unknown,
  attributes: EvalTrace["resourceSpans"][number]["scopeSpans"][number]["spans"][number]["attributes"],
) {
  const parsed = EvalTraceSchema.parse(traceInput)
  return EvalTraceSchema.parse({
    ...parsed,
    resourceSpans: parsed.resourceSpans.map((resource) => ({
      ...resource,
      scopeSpans: resource.scopeSpans.map((scope) => ({
        ...scope,
        spans: scope.spans.map((span) => ({ ...span, attributes })),
      })),
    })),
  })
}

function stringAttribute(key: string, stringValue: string) {
  return { key, value: { stringValue } }
}

function nestedAttributeValue(
  depth: number,
): EvalTrace["resourceSpans"][number]["resource"]["attributes"][number]["value"] {
  if (depth === 1) return { stringValue: "bounded" }
  return { arrayValue: { values: [nestedAttributeValue(depth - 1)] } }
}

function structuredCloneWithoutCycle(trace: EvalTrace) {
  return JSON.parse(JSON.stringify(trace)) as {
    resourceSpans: Array<{
      scopeSpans: Array<{
        spans: Array<{
          attributes: Array<{ key: string; value: unknown }>
        }>
      }>
    }>
  }
}

function rebindFactTrace(fact: PairedTrajectoryArmFact, trace: EvalTrace): PairedTrajectoryArmFact {
  const traceDigest = calculateTraceDigest(trace)
  const outcomes = fact.bundle.outcomes.map((outcome) => ({
    ...outcome,
    trace_digest: traceDigest,
  }))
  return {
    ...fact,
    trace,
    bundle: bindVerifierOutcomes({
      trace,
      evalset: fact.evalset,
      receipt: fact.receipt,
      outcomes,
    }),
  }
}

function twoHundredCaseFact(): PairedTrajectoryArmFact {
  const allIds = Array.from({ length: 520 }, (_, index) => `trajectory-case-${index}`)
  const evalset = EvalsetSchema.parse(createEvalset(allIds))
  const receipt = partitionEvalset(evalset).receipt
  const expected = receipt.explore_case_ids.slice(0, 200)
  if (expected.length !== 200 || receipt.confirm_case_ids.length === 0)
    throw new Error("fixture needs 200 explore cases and a confirm inventory")
  const template = requiredAt(createTrace().resourceSpans, 0)
  const trace = {
    schema: "goppi.eval_trace.v1" as const,
    resourceSpans: expected.map((caseId, index) => ({
      resource: {
        attributes: template.resource.attributes.map((attribute) => {
          if (attribute.key === "eval.case_id") return stringAttribute("eval.case_id", caseId)
          if (attribute.key === "eval.split") return stringAttribute("eval.split", "held_in")
          if (attribute.key === "eval.run_id")
            return stringAttribute("eval.run_id", unit.repeat_run_id)
          return attribute
        }),
      },
      scopeSpans: [
        {
          spans: [
            {
              spanId: `llm-${index}`,
              startTimeUnixNano: String(index * 2 + 1),
              endTimeUnixNano: String(index * 2 + 2),
              attributes: [
                stringAttribute("openinference.span.kind", "LLM"),
                stringAttribute("eval.step.id", `assistant-${index}`),
              ],
            },
          ],
        },
      ],
    })),
  }
  const traceDigest = calculateTraceDigest(trace)
  const outcomes = expected.map((caseId) => ({
    ...createVerifierOutcome({
      caseId,
      split: "held_in",
      traceDigest,
      receipt,
      outcome: { kind: "binary", value: true },
    }),
    run_id: unit.repeat_run_id,
  }))
  const bundle = bindVerifierOutcomes({ trace, evalset, receipt, outcomes })
  const caseContext = {
    ...context,
    evalset_digest: receipt.evalset_digest,
    split_policy_digest: receipt.split_policy_digest,
    assignment_digest: receipt.assignment_digest,
    roster_count: expected.length,
    roster_digest: calculatePairedTrajectoryRosterDigest(expected),
  }
  return {
    unit,
    context: caseContext,
    bundle,
    trace,
    evalset,
    receipt,
    expected_case_ids: expected,
    case_origins: expected.map((caseId) => ({ case_id: caseId, origin: "pi_lifecycle" as const })),
    verifier_observations: expected.map((caseId) => ({
      case_id: caseId,
      status: "not_observed" as const,
    })),
  }
}

function requiredAt<T>(values: readonly T[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new Error(`missing fixture value ${index}`)
  return value
}
