import assert from "node:assert/strict"

import * as goppi from "@ntts9990/goppi"
import { assertSupportedPublicApi } from "./supported-public-api.mjs"

assertSupportedPublicApi(goppi)

const DIGEST_A = `sha256:${"a".repeat(64)}`
const DIGEST_B = `sha256:${"b".repeat(64)}`
const DIGEST_C = `sha256:${"c".repeat(64)}`

const baselineManifest = Object.freeze({
  system_prompt: DIGEST_A,
  tool_descriptions: DIGEST_A,
  tool_implementations: DIGEST_A,
  middleware: DIGEST_A,
  skills: DIGEST_A,
  subagents: DIGEST_A,
  memory: DIGEST_A,
})
const candidateManifest = Object.freeze({ ...baselineManifest, skills: DIGEST_B })

const splitPolicy = Object.freeze({
  schema: "goppi.split_policy.v1",
  algorithm: "sha256_threshold_v1",
  salt: "goppi-evalset-v1",
  confirm_fraction: 0.5,
})
const evalsetPayload = Object.freeze({
  schema: "goppi.evalset.v1",
  evalset_id: "packed-consumer-v1",
  created_at: "2026-08-26T09:00:00Z",
  purpose: "development",
  classification: "synthetic_fixture",
  reporting: { benchmark_claims: "prohibited" },
  split_policy: splitPolicy,
  cases: ["case-001", "case-002"].map((caseId) => ({
    case_id: caseId,
    family: "packed-consumer",
    instruction: `Complete ${caseId}.`,
    verifier: {
      verifier_id: "synthetic-exit-code-v1",
      verifier_digest: DIGEST_A,
      outcome: "binary",
      deterministic: true,
    },
    budget: { max_steps: 10, max_tokens: 1_000, max_cost_usd: 1, timeout_ms: 30_000 },
    source: { kind: "synthetic", reference: caseId, content_digest: DIGEST_B },
    content_digest: DIGEST_C,
  })),
})
const evalset = goppi.EvalsetSchema.parse({
  ...evalsetPayload,
  content_digest: goppi.calculateEvalsetDigest(evalsetPayload),
})
const receipt = goppi.partitionEvalset(evalset).receipt
assert.equal(goppi.assignSplit("case-002", splitPolicy), "confirm")

function capture(event, observedAtUnixNano) {
  return { observed_at_unix_nano: observedAtUnixNano, event }
}

const usage = Object.freeze({
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})
const events = Object.freeze([
  capture(
    {
      type: "session",
      version: 3,
      id: "packed-session",
      timestamp: "2026-08-26T10:00:00.000Z",
      cwd: "/private/packed-consumer",
    },
    "100",
  ),
  capture({ type: "agent_start" }, "101"),
  capture({ type: "turn_start" }, "102"),
  capture(
    {
      type: "message_start",
      message: { role: "assistant", content: [{ type: "text", text: "private" }] },
    },
    "103",
  ),
  capture(
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "private" }],
        api: "openai-responses",
        provider: "openai",
        model: "packed-model",
        usage,
        stopReason: "stop",
        timestamp: 0,
      },
    },
    "104",
  ),
  capture({ type: "turn_end", message: { role: "assistant" }, toolResults: [] }, "105"),
  capture({ type: "agent_end", messages: [], willRetry: false }, "106"),
  capture({ type: "agent_settled" }, "107"),
])

function adaptVariant(variantId, runId, agentDigest, harnessManifest) {
  return goppi.adaptPiJson(
    {
      case_id: "case-002",
      variant_id: variantId,
      split: "held_out",
      run_id: runId,
      config_digest: DIGEST_C,
      agent_digest: agentDigest,
      harness_manifest: harnessManifest,
    },
    events,
  )
}

function bindVariant(variantId, runId, agentDigest, harnessManifest) {
  const trace = adaptVariant(variantId, runId, agentDigest, harnessManifest)
  const outcome = {
    schema: "goppi.verifier_outcome.v1",
    case_id: "case-002",
    run_id: runId,
    variant_id: variantId,
    split: "held_out",
    agent: { version: agentDigest, manifest: harnessManifest },
    config_hash: DIGEST_C,
    verifier: { verifier_id: "synthetic-exit-code-v1", verifier_digest: DIGEST_A },
    trace_digest: goppi.calculateTraceDigest(trace),
    evalset_digest: receipt.evalset_digest,
    split_policy_digest: receipt.split_policy_digest,
    assignment_digest: receipt.assignment_digest,
    outcome: { kind: "binary", value: true },
  }
  return goppi.bindVerifierOutcomes({ trace, evalset, receipt, outcomes: [outcome] })
}

const baseline = bindVariant("baseline", "baseline-run", DIGEST_A, baselineManifest)
const candidate = bindVariant("candidate", "candidate-run", DIGEST_B, candidateManifest)
const patch = goppi.sealPatchManifestV2({
  schema: "goppi.patch_manifest.v2",
  patch_id: "packed-patch",
  created_at: "2026-08-26T09:00:00Z",
  parent: { harness_version: DIGEST_A, manifest: baselineManifest },
  candidate: { harness_version: DIGEST_B, manifest: candidateManifest },
  attribution: { mode: "single_component", component: "skills" },
  evidence_refs: [{ kind: "trace", digest: baseline.trace_digest }],
  root_cause: {
    component: "skills",
    hypothesis: "The verification skill lacks a required check.",
    evidence_refs: [baseline.trace_digest],
  },
  changes: [
    {
      component: "skills",
      path: "harness/skills/verification/SKILL.md",
      operation: "modify",
      before_digest: DIGEST_A,
      after_digest: DIGEST_B,
    },
  ],
  prediction: {
    benefit: "The candidate completes the verification check.",
    regressions: [{ risk: "The added check may increase latency.", case_ids: ["case-001"] }],
  },
  constraints: { write_scope: "harness_only", rollout_budget: { max_runs: 2, max_cost_usd: 2 } },
})
const policy = goppi.sealGateClaimPolicy({
  schema: "goppi.gate_claim_policy.v1",
  required_claims: {
    same_batch: [{ claim_id: "catastrophe_absence", effect: "disqualifying" }],
    held_in: [{ claim_id: "target_improvement", effect: "disqualifying" }],
    held_out: [
      { claim_id: "confirmation_readiness", effect: "validity" },
      { claim_id: "non_regression", effect: "validity" },
      { claim_id: "evaluation_reliability", effect: "validity" },
    ],
  },
})
const evidence = goppi.assembleEvidence({
  patch,
  policy,
  baseline,
  candidate,
  observations: { tasks: 1, runs_per_task: 1, paired: 1, missing: 0 },
  signals: [
    {
      kind: "interval",
      claim_id: "non_regression",
      read: "pass",
      method: "consumer-supplied-interval",
      estimand: "paired outcome difference",
      estimate: 0,
      interval: { level: 0.9, low: 0, high: 0 },
    },
    {
      kind: "reliability",
      claim_id: "confirmation_readiness",
      read: "not_measured",
      method: "consumer-supplied-confirmation-readiness",
      score: 0,
    },
    {
      kind: "reliability",
      claim_id: "evaluation_reliability",
      read: "pass",
      method: "consumer-supplied-reliability",
      score: 1,
    },
  ],
  hard_failures: [],
  limitations: [],
})
const decision = goppi.evaluateAcceptance({
  schema: "goppi.gate_evaluation_request.v1",
  policy,
  evidence,
  current_state: "screened",
})

assert.deepEqual(goppi.AcceptanceDecisionSchema.parse(decision), decision)
assert.equal(decision.classification, "indeterminate")
assert.equal(decision.human_review, "required")
assert.equal(decision.merge_authorized, false)
assert.deepEqual(
  goppi.evaluateAcceptance({
    schema: "goppi.gate_evaluation_request.v1",
    policy,
    evidence,
    current_state: "screened",
  }),
  decision,
)

assert.throws(
  () => goppi.bindVerifierOutcomes({}),
  (error) =>
    error instanceof goppi.VerifierBindingError &&
    error.code === goppi.BindingFailureCode.invalidInput,
)
await assert.rejects(
  import("@ntts9990/goppi/dist/binding/bind.js"),
  (error) => error instanceof Error && error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
)

console.log(
  JSON.stringify({
    classification: decision.classification,
    human_review: decision.human_review,
    merge_authorized: decision.merge_authorized,
    deterministic: true,
  }),
)
