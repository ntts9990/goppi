import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  createPairedTrajectoryAdmission,
  PairedTrajectoryCaptureEnvelopeSchema,
  recordPairedTrajectory,
} from "../../../src/application/live-execution/paired-trajectory-store.js"
import { bindVerifierOutcomes } from "../../../src/binding/bind.js"
import {
  buildPairedTrajectoryCapture,
  calculatePairedTrajectoryPolicyDigest,
  calculatePairedTrajectoryRosterDigest,
  createPairedTrajectoryRetentionPolicy,
  measurePairedTrajectoryCanonicalBytes,
  PAIRED_TRAJECTORY_CAPTURE_PROFILE,
  PAIRED_TRAJECTORY_LIMITS,
  type PairedTrajectoryArmFact,
  PairedTrajectoryCaptureSchema,
} from "../../../src/binding/paired-trajectory.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { EvalTraceSchema } from "../../../src/contracts/trace.js"
import { EvalsetSchema } from "../../../src/evalset/types.js"
import { createBindingRequest } from "../../binding/fixtures.js"

const A = `sha256:${"a".repeat(64)}`
const B = `sha256:${"b".repeat(64)}`
const KEY = new Uint8Array(32).fill(9)
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("paired trajectory final envelope quotas", () => {
  it("retains an exact 111,820-byte authenticated envelope and compacts one byte over", async () => {
    const policy = createPairedTrajectoryRetentionPolicy(600)
    expect(policy.slot_quota_bytes).toBe(PAIRED_TRAJECTORY_LIMITS.minSlotBytes)
    const base = retainedFact("")
    const admission = admissionFor(base)
    const baseCapture = buildPairedTrajectoryCapture(base, policy)
    if (baseCapture.source_availability !== "retained") throw new Error("expected retained base")
    const baseEnvelopeBytes = estimatedFinalEnvelopeBytes(admission.content_digest, baseCapture)
    const paddingBytes = policy.slot_quota_bytes - baseEnvelopeBytes
    expect(paddingBytes).toBeGreaterThan(0)

    const exactFact = retainedFact("x".repeat(paddingBytes))
    const exactCapture = buildPairedTrajectoryCapture(exactFact, policy)
    if (exactCapture.source_availability !== "retained") throw new Error("expected exact retained")
    expect(estimatedFinalEnvelopeBytes(admission.content_digest, exactCapture)).toBe(
      policy.slot_quota_bytes,
    )
    const exact = await recordPairedTrajectory({
      projectRoot: await temporaryRoot("exact"),
      admission,
      fact: exactFact,
      resumeEvidence: { observations: [], replay_attempt_ids: [] },
      key: KEY,
    })
    expect(exact.effective_capture.source_availability).toBe("retained")
    expect(measurePairedTrajectoryCanonicalBytes(exact.envelope)).toBe(policy.slot_quota_bytes)

    const overFact = retainedFact("x".repeat(paddingBytes + 1))
    const over = await recordPairedTrajectory({
      projectRoot: await temporaryRoot("over"),
      admission,
      fact: overFact,
      resumeEvidence: { observations: [], replay_attempt_ids: [] },
      key: KEY,
    })
    expect(over.effective_capture).toMatchObject({
      source_availability: "not_retained",
      unavailable_reason: "capture_limit_exceeded",
      capture_completeness: "incomplete",
    })
    expect(measurePairedTrajectoryCanonicalBytes(over.envelope)).toBeLessThanOrEqual(
      PAIRED_TRAJECTORY_LIMITS.maxUnavailableBytes,
    )
  })

  it("fits maximum bounded admission and unavailable records within every fixed allocation", () => {
    const policy = createPairedTrajectoryRetentionPolicy(600)
    const fact = retainedFact("")
    const admission = createPairedTrajectoryAdmission(
      {
        cycle_run_id: A,
        plan_digest: A,
        execution_identity_digest: A,
        core_reservation_digest: A,
        capture_profile: PAIRED_TRAJECTORY_CAPTURE_PROFILE,
        planned_repeat_count: 100,
        planned_unit_count: 600,
        retention_policy: policy,
        policy_digest: calculatePairedTrajectoryPolicyDigest(policy),
      },
      KEY,
    )
    const capture = PairedTrajectoryCaptureSchema.parse({
      unit: {
        ...fact.unit,
        stage: "same_batch",
        repeat_index: 99,
        arm: "candidate",
      },
      context: {
        ...fact.context,
        runner_model: "m".repeat(128),
        declared_repeats: 100,
        roster_count: Number.MAX_SAFE_INTEGER,
        roster_digest: A,
      },
      bundle_digest: A,
      roster_count: Number.MAX_SAFE_INTEGER,
      roster_digest: A,
      source_availability: "storage_failure",
      unavailable_reason: "source_storage_write_failed",
      capture_completeness: "incomplete",
    })
    const payload = {
      schema: "goppi.paired_trajectory_capture.v1" as const,
      admission_digest: admission.content_digest,
      capture,
    }
    const envelope = PairedTrajectoryCaptureEnvelopeSchema.parse({
      ...payload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:paired-trajectory-capture:v1",
        canonicalJson(payload),
      ]),
      authentication_tag: A,
    })
    const admissionBytes = measurePairedTrajectoryCanonicalBytes(admission)
    const unavailableBytes = measurePairedTrajectoryCanonicalBytes(envelope)

    expect(admissionBytes).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes)
    expect(unavailableBytes).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.maxUnavailableBytes)
    expect(unavailableBytes).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.minSlotBytes)
    expect(PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes + 600 * policy.slot_quota_bytes).toBe(
      67_108_384,
    )
    expect(
      PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes + 600 * policy.slot_quota_bytes,
    ).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.maxRunBytes)
  })
})

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-trajectory-quota-${label}-`))
  roots.add(root)
  return root
}

function admissionFor(fact: PairedTrajectoryArmFact) {
  const policy = createPairedTrajectoryRetentionPolicy(600)
  return createPairedTrajectoryAdmission(
    {
      cycle_run_id: fact.unit.cycle_run_id,
      plan_digest: fact.context.plan_digest,
      execution_identity_digest: fact.context.execution_identity_digest,
      core_reservation_digest: A,
      capture_profile: PAIRED_TRAJECTORY_CAPTURE_PROFILE,
      planned_repeat_count: 100,
      planned_unit_count: 600,
      retention_policy: policy,
      policy_digest: calculatePairedTrajectoryPolicyDigest(policy),
    },
    KEY,
  )
}

function retainedFact(padding: string): PairedTrajectoryArmFact {
  const request = createBindingRequest()
  const caseId = "case-001"
  const trace = EvalTraceSchema.parse({
    ...request.trace,
    resourceSpans: request.trace.resourceSpans.map((resource) => ({
      ...resource,
      resource: {
        attributes: resource.resource.attributes.map((attribute) =>
          attribute.key === "eval.run_id"
            ? stringAttribute("eval.run_id", A)
            : attribute.key === "eval.config_hash"
              ? stringAttribute("eval.config_hash", B)
              : attribute,
        ),
      },
      scopeSpans: resource.scopeSpans.map((scope) => ({
        ...scope,
        spans: scope.spans.map((span) => ({
          ...span,
          attributes: [
            ...span.attributes,
            { key: "private.padding", value: { stringValue: padding } },
          ],
        })),
      })),
    })),
  })
  const traceDigest = calculateTraceDigest(trace)
  const bundle = bindVerifierOutcomes({
    ...request,
    trace,
    outcomes: request.outcomes.map((outcome) => ({
      ...outcome,
      run_id: A,
      trace_digest: traceDigest,
    })),
  })
  return {
    unit: {
      cycle_run_id: A,
      stage_run_id: A,
      stage: "held_in",
      stage_input_digest: A,
      repeat_index: 0,
      repeat_run_id: A,
      arm: "candidate",
    },
    context: {
      plan_digest: A,
      execution_identity_digest: A,
      approved_draft_digest: A,
      evalset_digest: request.receipt.evalset_digest,
      split_policy_digest: request.receipt.split_policy_digest,
      assignment_digest: request.receipt.assignment_digest,
      config_digest: B,
      runner_profile: "pi_1_3_0",
      runner_model: "example-model-1",
      runner_base_identity_digest: A,
      verifier_profile_identity_digest: A,
      verifier_runtime_digest: A,
      baseline_snapshot_digest: A,
      candidate_snapshot_digest: A,
      harness_identity_digest: A,
      primary_policy_digest: A,
      budget_policy_digest: A,
      declared_repeats: 100,
      roster_count: 1,
      roster_digest: calculatePairedTrajectoryRosterDigest([caseId]),
    },
    bundle,
    trace,
    evalset: EvalsetSchema.parse(request.evalset),
    receipt: request.receipt,
    expected_case_ids: [caseId],
    case_origins: [{ case_id: caseId, origin: "pi_lifecycle" }],
    verifier_observations: [{ case_id: caseId, status: "not_observed" }],
  }
}

function estimatedFinalEnvelopeBytes(admissionDigest: string, capture: unknown): number {
  return measurePairedTrajectoryCanonicalBytes({
    schema: "goppi.paired_trajectory_capture.v1",
    admission_digest: admissionDigest,
    capture,
    content_digest: A,
    authentication_tag: A,
  })
}

function stringAttribute(key: string, stringValue: string) {
  return { key, value: { stringValue } }
}
