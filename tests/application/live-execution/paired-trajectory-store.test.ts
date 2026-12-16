import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  createPairedTrajectoryAdmission,
  loadPairedTrajectoryCaptureEnvelope,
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
  PAIRED_TRAJECTORY_LIMITS,
  type PairedTrajectoryArmFact,
} from "../../../src/binding/paired-trajectory.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { EvalTraceSchema } from "../../../src/contracts/trace.js"
import { EvalsetSchema } from "../../../src/evalset/types.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"
import { createBindingRequest } from "../../binding/fixtures.js"

const A = `sha256:${"a".repeat(64)}`
const B = `sha256:${"b".repeat(64)}`
const KEY = new Uint8Array(32).fill(7)

describe("paired trajectory private store", () => {
  it("publishes one authenticated slot and makes identical concurrent writes idempotent", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-store-"))
    try {
      const fact = unavailableFact("a")
      const admission = admissionFor(fact)
      const write = () =>
        recordPairedTrajectory({
          projectRoot: root,
          admission,
          fact,
          resumeEvidence: { observations: [], replay_attempt_ids: [] },
          key: KEY,
        })
      const results = await Promise.all([write(), write()])
      expect(results.map(({ publication }) => publication).sort()).toEqual(["created", "existing"])
      const stored = await loadPairedTrajectoryCaptureEnvelope({
        projectRoot: root,
        unit: fact.unit,
        maxBytes: admission.retention_policy.slot_quota_bytes,
        key: KEY,
      })
      expect(stored.capture).toMatchObject({
        bundle_digest: fact.bundle.content_digest,
        source_availability: "not_retained",
        unavailable_reason: "receipt_derived_trace",
      })
      await expect(
        loadPairedTrajectoryCaptureEnvelope({
          projectRoot: root,
          unit: fact.unit,
          maxBytes: admission.retention_policy.slot_quota_bytes,
          key: new Uint8Array(32),
        }),
      ).rejects.toMatchObject({ code: "PAIRED_TRAJECTORY_AUTHENTICATION_FAILED" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses an occupied slot with a changed bundle and no authenticated resume proof", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-conflict-"))
    try {
      const first = unavailableFact("a")
      const admission = admissionFor(first)
      await recordPairedTrajectory({
        projectRoot: root,
        admission,
        fact: first,
        resumeEvidence: { observations: [], replay_attempt_ids: [] },
        key: KEY,
      })
      await expect(
        recordPairedTrajectory({
          projectRoot: root,
          admission,
          fact: unavailableFact("b"),
          resumeEvidence: { observations: [], replay_attempt_ids: [] },
          key: KEY,
        }),
      ).rejects.toMatchObject({ code: "PAIRED_TRAJECTORY_CAPTURE_CONFLICT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses a foreign authenticated admission for an occupied slot without changing bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-admission-conflict-"))
    try {
      const fact = unavailableFact("a")
      const admission = admissionFor(fact)
      await recordPairedTrajectory({
        projectRoot: root,
        admission,
        fact,
        resumeEvidence: { observations: [], replay_attempt_ids: [] },
        key: KEY,
      })
      const before = await loadPairedTrajectoryCaptureEnvelope({
        projectRoot: root,
        unit: fact.unit,
        maxBytes: admission.retention_policy.slot_quota_bytes,
        key: KEY,
      })
      const foreign = admissionFor(fact, B)
      await expect(
        recordPairedTrajectory({
          projectRoot: root,
          admission: foreign,
          fact,
          resumeEvidence: { observations: [], replay_attempt_ids: [] },
          key: KEY,
        }),
      ).rejects.toMatchObject({ code: "PAIRED_TRAJECTORY_ADMISSION_MISMATCH" })
      expect(
        await loadPairedTrajectoryCaptureEnvelope({
          projectRoot: root,
          unit: fact.unit,
          maxBytes: admission.retention_policy.slot_quota_bytes,
          key: KEY,
        }),
      ).toEqual(before)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses a foreign authenticated admission that wins the publication race", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-admission-race-"))
    const foreignRoot = await mkdtemp(join(tmpdir(), "goppi-trajectory-admission-race-source-"))
    try {
      const fact = unavailableFact("a")
      const current = admissionFor(fact)
      const foreign = admissionFor(fact, B)
      const foreignStored = await recordPairedTrajectory({
        projectRoot: foreignRoot,
        admission: foreign,
        fact,
        resumeEvidence: { observations: [], replay_attempt_ids: [] },
        key: KEY,
      })
      await expect(
        recordPairedTrajectory(
          {
            projectRoot: root,
            admission: current,
            fact,
            resumeEvidence: { observations: [], replay_attempt_ids: [] },
            key: KEY,
          },
          {
            writeImmutable: async (writeRoot, relative, value) => {
              await writeImmutableProjectJson(writeRoot, relative, foreignStored.envelope)
              return writeImmutableProjectJson(writeRoot, relative, value)
            },
          },
        ),
      ).rejects.toMatchObject({ code: "PAIRED_TRAJECTORY_ADMISSION_MISMATCH" })
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(foreignRoot, { recursive: true, force: true })
    }
  })

  it("surfaces publication failure as a sanitized storage error without a marker", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-storage-failure-"))
    try {
      const fact = unavailableFact("a")
      await expect(
        recordPairedTrajectory(
          {
            projectRoot: root,
            admission: admissionFor(fact),
            fact,
            resumeEvidence: { observations: [], replay_attempt_ids: [] },
            key: KEY,
          },
          {
            writeImmutable: async () => {
              throw new Error("PRIVATE_CANARY")
            },
          },
        ),
      ).rejects.toMatchObject({ code: "PAIRED_TRAJECTORY_STORAGE_FAILED" })
      await expect(
        readdir(join(root, ".goppi/runs", A.slice(7), "trajectory-v1")),
      ).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps maximum admission and unavailable envelope bytes inside fixed allocations", () => {
    const base = unavailableFact("a")
    const policy = createPairedTrajectoryRetentionPolicy(600)
    const admission = createPairedTrajectoryAdmission(
      {
        cycle_run_id: A,
        plan_digest: A,
        execution_identity_digest: A,
        core_reservation_digest: A,
        capture_profile: "native_pi_1_3_lifecycle.v1",
        planned_repeat_count: 100,
        planned_unit_count: 600,
        retention_policy: policy,
        policy_digest: calculatePairedTrajectoryPolicyDigest(policy),
      },
      KEY,
    )
    const capture = {
      unit: base.unit,
      context: { ...base.context, declared_repeats: 100, roster_count: 10_000, roster_digest: A },
      bundle_digest: A,
      roster_count: 10_000,
      roster_digest: A,
      source_availability: "not_retained" as const,
      unavailable_reason: "receipt_derived_trace" as const,
      capture_completeness: "incomplete" as const,
    }
    const payload = {
      schema: "goppi.paired_trajectory_capture.v1" as const,
      admission_digest: A,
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
    const admissionBytes = Buffer.byteLength(`${canonicalJson(admission)}\n`, "utf8")
    const unavailableBytes = Buffer.byteLength(`${canonicalJson(envelope)}\n`, "utf8")
    expect(admissionBytes).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes)
    expect(unavailableBytes).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.maxUnavailableBytes)
    expect(unavailableBytes).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.minSlotBytes)
    expect(
      PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes + 600 * policy.slot_quota_bytes,
    ).toBeLessThanOrEqual(PAIRED_TRAJECTORY_LIMITS.maxRunBytes)
  })

  it("falls back when final envelope overhead crosses a slot quota", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-envelope-overhead-"))
    try {
      const policy = createPairedTrajectoryRetentionPolicy(600)
      const base = retainedFactWithPadding("")
      const initial = buildPairedTrajectoryCapture(base, policy)
      if (initial.source_availability !== "retained") throw new Error("expected retained base")
      const target = policy.slot_quota_bytes - 64
      const padding = "x".repeat(target - measurePairedTrajectoryCanonicalBytes(initial))
      const fact = retainedFactWithPadding(padding)
      const capture = buildPairedTrajectoryCapture(fact, policy)
      expect(capture.source_availability).toBe("retained")
      expect(measurePairedTrajectoryCanonicalBytes(capture)).toBeLessThanOrEqual(
        policy.slot_quota_bytes,
      )
      const admission = createPairedTrajectoryAdmission(
        {
          cycle_run_id: A,
          plan_digest: A,
          execution_identity_digest: A,
          core_reservation_digest: A,
          capture_profile: "native_pi_1_3_lifecycle.v1",
          planned_repeat_count: 100,
          planned_unit_count: 600,
          retention_policy: policy,
          policy_digest: calculatePairedTrajectoryPolicyDigest(policy),
        },
        KEY,
      )
      const stored = await recordPairedTrajectory({
        projectRoot: root,
        admission,
        fact,
        resumeEvidence: { observations: [], replay_attempt_ids: [] },
        key: KEY,
      })
      expect(stored.effective_capture).toMatchObject({
        source_availability: "not_retained",
        unavailable_reason: "capture_limit_exceeded",
      })
      expect(measurePairedTrajectoryCanonicalBytes(stored.envelope)).toBeLessThanOrEqual(
        PAIRED_TRAJECTORY_LIMITS.maxUnavailableBytes,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

function admissionFor(fact: PairedTrajectoryArmFact, coreReservationDigest = A) {
  const policy = createPairedTrajectoryRetentionPolicy(6)
  return createPairedTrajectoryAdmission(
    {
      cycle_run_id: fact.unit.cycle_run_id,
      plan_digest: fact.context.plan_digest,
      execution_identity_digest: fact.context.execution_identity_digest,
      core_reservation_digest: coreReservationDigest,
      capture_profile: "native_pi_1_3_lifecycle.v1",
      planned_repeat_count: 1,
      planned_unit_count: 6,
      retention_policy: policy,
      policy_digest: calculatePairedTrajectoryPolicyDigest(policy),
    },
    KEY,
  )
}

function unavailableFact(salt: string): PairedTrajectoryArmFact {
  const caseId = "case-001"
  const request = createBindingRequest()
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
        spans: scope.spans.map((span) => ({ ...span, spanId: `${span.spanId}-${salt}` })),
      })),
    })),
  })
  const traceDigest = calculateTraceDigest(trace)
  const outcomes = request.outcomes.map((outcome) => ({
    ...outcome,
    run_id: A,
    trace_digest: traceDigest,
  }))
  const bundle = bindVerifierOutcomes({ ...request, trace, outcomes })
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
      declared_repeats: 1,
      roster_count: 1,
      roster_digest: calculatePairedTrajectoryRosterDigest([caseId]),
    },
    bundle,
    trace,
    evalset: EvalsetSchema.parse(request.evalset),
    receipt: request.receipt,
    expected_case_ids: [caseId],
    case_origins: [
      {
        case_id: caseId,
        origin: "receipt_derived",
        runner_attempt_id: "attempt-1",
        recovery: "replayed_missing_answer",
      },
    ],
    verifier_observations: [{ case_id: caseId, status: "not_observed" }],
  }
}

function retainedFactWithPadding(padding: string): PairedTrajectoryArmFact {
  const base = unavailableFact("retained")
  const resource = base.trace.resourceSpans[0]
  const scope = resource?.scopeSpans[0]
  const span = scope?.spans[0]
  if (resource === undefined || scope === undefined || span === undefined)
    throw new Error("missing trace fixture")
  const trace = EvalTraceSchema.parse({
    ...base.trace,
    resourceSpans: [
      {
        ...resource,
        scopeSpans: [{ ...scope, spans: [{ ...span, spanId: `${span.spanId}${padding}` }] }],
      },
    ],
  })
  const traceDigest = calculateTraceDigest(trace)
  const bundle = bindVerifierOutcomes({
    trace,
    evalset: base.evalset,
    receipt: base.receipt,
    outcomes: base.bundle.outcomes.map((outcome) => ({ ...outcome, trace_digest: traceDigest })),
  })
  return {
    ...base,
    context: { ...base.context, declared_repeats: 100 },
    trace,
    bundle,
    case_origins: [{ case_id: "case-001", origin: "pi_lifecycle" }],
  }
}

function stringAttribute(key: string, value: string) {
  return { key, value: { stringValue: value } } as const
}
